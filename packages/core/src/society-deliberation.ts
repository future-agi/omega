/**
 * Generalized N-agent multi-model society deliberation orchestrator.
 *
 * Supports arbitrary N >= 2 heterogeneous agents across answer deliberation
 * (clean-room parallel solve -> quality-gated quorum fast-path -> anonymized
 * peer cross-examination -> orthogonal adjudication/synthesis) and patch
 * deliberation (parallel proposals -> N x N adversarial cross-testing matrix
 * -> policy-verified fast-path or best-of-breed patch synthesis).
 *
 * Keeps `DualFamilyTribunalOrchestrator` 100% backward-compatible and uses
 * WeakMap attachment helpers to avoid widening existing public option types.
 */

import { isProviderRefusalError } from "./dual-family-tribunal.js";
import type { PolicyPreMutationVerifier } from "./policy-prewrite-verifier.js";

/** Native operating mode for multi-agent society deliberation. */
export type DeliberationMode = "answer" | "patch" | "auto";

/** Reason society deliberation was activated. */
export type DeliberationTrigger =
  | "auto_multimodel"
  | "explicit"
  | "stagnation"
  | "high_risk_mutation"
  | "provider_refusal"
  | "effort_drop";

/** Final routing decision produced by `SocietyDeliberationOrchestrator`. */
export type DeliberationRoute =
  | "quorum_fastpath"
  | "peer_refined"
  | "synthesized"
  | "patch_fastpath"
  | "patch_synthesized"
  | "unresolved";

/** Specialist role hint assigned to a deliberation participant. */
export type DeliberationRole =
  | "architect"
  | "implementer"
  | "adversarial_tester"
  | "security_auditor"
  | "synthesizer"
  | (string & {});

/** Strategy used during Stage 1 of `patch` deliberation. */
export type PatchBuildStrategy = "isolated_proposals" | "cooperative_leased";

/** Structured trace event subtype emitted during society deliberation. */
export type DeliberationEventSubtype =
  | "society.deliberation.started"
  | "society.deliberation.round"
  | "society.deliberation.quorum"
  | "society.deliberation.matrix"
  | "society.deliberation.synthesized";

/** Reason a participant's output was excluded from quorum eligibility. */
export type DeliberationExclusionReason =
  "refusal" | "abstention" | "empty" | "effort_drop" | "error";

/** Reasoning token sample checked for silent high-effort reasoning drops. */
export interface ReasoningEffortSample {
  readonly reasoningTokens?: number;
  readonly requestedEffort?: string;
  readonly outputTokens?: number;
  readonly rawText?: string;
}

/** Output returned by a single member during one deliberation round. */
export interface DeliberationMemberResult<TAnswer = string> {
  readonly answer: TAnswer | null;
  readonly rawText: string;
  readonly servedModel?: string;
  readonly refused?: boolean;
  readonly error?: string;
  readonly reasoningTokens?: number;
  readonly requestedEffort?: string;
  readonly evidence?: readonly string[];
  readonly confidence?: number;
}

/** Anonymized peer claim shared during cross-examination to neutralize bandwagon bias. */
export interface DeliberationPeerClaim {
  /** Neutral label such as "Candidate A", "Candidate B", etc. */
  readonly label: string;
  readonly answerSummary: string;
  readonly derivationTail: string;
  readonly evidence?: readonly string[];
}

/** Input passed to each `DeliberationMember.run` invocation. */
export interface DeliberationRoundInput {
  readonly prompt: string;
  readonly systemPrompt?: string;
  /** 0 for Stage 1 clean-room independent solve; >= 1 for peer cross-examination rounds. */
  readonly round: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Present when round >= 1: anonymized peer claims with model/family identities stripped. */
  readonly anonymizedPeers?: readonly DeliberationPeerClaim[];
  readonly crossExamPrompt?: string;
}

/** Participant in an N-agent `answer` deliberation panel. */
export interface DeliberationMember<TAnswer = string> {
  readonly id: string;
  readonly model: string;
  readonly provider?: string;
  readonly family?: string;
  readonly role?: DeliberationRole;
  readonly apex?: boolean;
  readonly run: (input: DeliberationRoundInput) => Promise<DeliberationMemberResult<TAnswer>>;
}

/** Recorded outcome of one member within a single deliberation round. */
export interface DeliberationMemberSnapshot<TAnswer = string> {
  readonly memberId: string;
  readonly model: string;
  readonly family: string;
  readonly role?: DeliberationRole;
  readonly result: DeliberationMemberResult<TAnswer>;
  readonly excludedReason?: DeliberationExclusionReason;
}

/** Snapshot of one completed deliberation round. */
export interface DeliberationRoundSnapshot<TAnswer = string> {
  readonly round: number;
  readonly members: readonly DeliberationMemberSnapshot<TAnswer>[];
  readonly quorumReached: boolean;
  readonly quorumSize: number;
  readonly quorumThreshold: number;
}

/** Record of a member excluded from quorum voting. */
export interface DeliberationExcludedMember {
  readonly memberId: string;
  readonly round: number;
  readonly reason: DeliberationExclusionReason;
}

/** Input supplied to the orthogonal adjudicator / synthesizer when quorum is not reached. */
export interface DeliberationSynthesizerInput<TAnswer = string> {
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly rounds: readonly DeliberationRoundSnapshot<TAnswer>[];
  readonly anonymizedClaims: readonly DeliberationPeerClaim[];
  readonly dissentSummary: string;
  readonly synthesizerSystemPrompt: string;
  readonly synthesizerUserPrompt: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Orthogonal adjudicator / synthesizer function for `answer` mode. */
export type DeliberationSynthesizerFn<TAnswer = string> = (
  input: DeliberationSynthesizerInput<TAnswer>,
) => Promise<DeliberationMemberResult<TAnswer>>;

/** Patch proposal produced by a participant in `patch` deliberation mode. */
export interface PatchProposal {
  readonly memberId: string;
  readonly model: string;
  readonly family: string;
  readonly diff: string;
  readonly summary?: string;
  readonly testSuiteId?: string;
  readonly testDescription?: string;
  readonly filesTouched?: readonly string[];
  readonly refused?: boolean;
  readonly error?: string;
}

/** Input provided to `PatchDeliberationMember.proposePatch`. */
export interface PatchProposalInput {
  readonly prompt: string;
  readonly strategy: PatchBuildStrategy;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Participant in an N-agent `patch` deliberation panel. */
export interface PatchDeliberationMember {
  readonly id: string;
  readonly model: string;
  readonly provider?: string;
  readonly family?: string;
  readonly role?: DeliberationRole;
  readonly apex?: boolean;
  readonly proposePatch: (
    input: PatchProposalInput,
  ) => Promise<Omit<PatchProposal, "memberId" | "model" | "family">>;
}

/** Single cell outcome in the N x N adversarial patch cross-test matrix. */
export interface PatchCrossTestCell {
  readonly patchMemberId: string;
  readonly testMemberId: string;
  readonly passed: boolean;
  readonly failingCases?: readonly string[];
  readonly output?: string;
}

/** Full N x N adversarial cross-testing matrix across peer patches and peer test suites. */
export interface PatchCrossTestMatrix {
  readonly patchMemberIds: readonly string[];
  readonly testMemberIds: readonly string[];
  /** `passMatrix[patchIndex][testIndex]` is true when patch i passes test suite j. */
  readonly passMatrix: readonly (readonly boolean[])[];
  readonly cells: readonly PatchCrossTestCell[];
  readonly passRatesByPatch: Readonly<Record<string, number>>;
  readonly bestPatchMemberId: string | null;
}

/** Function that evaluates `patch` against `testOwner`'s adversarial test suite. */
export type PatchCrossTestRunnerFn = (
  patch: PatchProposal,
  testOwner: PatchProposal,
) => Promise<{
  readonly passed: boolean;
  readonly failingCases?: readonly string[];
  readonly output?: string;
}>;

/** Input supplied to the best-of-breed patch synthesizer. */
export interface PatchSynthesizerInput {
  readonly prompt: string;
  readonly proposals: readonly PatchProposal[];
  readonly matrix: PatchCrossTestMatrix;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Synthesizer that merges verified strengths of top patches to satisfy all peer test suites. */
export type PatchSynthesizerFn = (
  input: PatchSynthesizerInput,
) => Promise<
  Omit<PatchProposal, "memberId" | "model" | "family"> & {
    readonly memberId?: string;
    readonly model?: string;
    readonly family?: string;
  }
>;

/** Structured trace event emitted by `SocietyDeliberationOrchestrator` and `society-tree.ts`. */
export interface DeliberationTraceEvent {
  readonly subtype: DeliberationEventSubtype;
  readonly mode: Exclude<DeliberationMode, "auto">;
  readonly memberCount: number;
  readonly distinctModelCount: number;
  readonly round?: number;
  readonly quorumSize?: number;
  readonly quorumThreshold?: number;
  readonly route?: DeliberationRoute;
  readonly excludedCount?: number;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** Configuration options for `SocietyDeliberationOrchestrator`. */
export interface SocietyDeliberationOptions<TAnswer = string> {
  /** Members for `answer` deliberation (required when calling `deliberateAnswer`). */
  readonly members?: readonly DeliberationMember<TAnswer>[];
  /** Members for `patch` deliberation (required when calling `deliberatePatch`). */
  readonly patchMembers?: readonly PatchDeliberationMember[];
  /** Primary orthogonal adjudicator / synthesizer for `answer` mode. */
  readonly synthesizer?: DeliberationSynthesizerFn<TAnswer>;
  /** Fallback adjudicator / synthesizer used automatically if primary hits a provider refusal. */
  readonly fallbackSynthesizer?: DeliberationSynthesizerFn<TAnswer>;
  /** Runner for N x N adversarial patch cross-testing in `patch` mode. */
  readonly runPatchTest?: PatchCrossTestRunnerFn;
  /** Best-of-breed patch synthesizer invoked when no single patch passes 100% of peer suites. */
  readonly patchSynthesizer?: PatchSynthesizerFn;
  /** Optional `PolicyPreMutationVerifier` gate applied before accepting a winning or synthesized patch. */
  readonly policyVerifier?: PolicyPreMutationVerifier;
  /** Minimum cluster size required for quorum (default: unanimous 2/2 for N=2, Math.ceil(N/2) for N>=3). */
  readonly quorumThreshold?: number;
  /** Number of anonymized peer cross-examination rounds after clean-room solve (default: 1). */
  readonly maxRounds?: number;
  /** Equality predicate for answer clustering (default: trimmed case-insensitive strings / Object.is). */
  readonly answersEqual?: (a: TAnswer, b: TAnswer) => boolean;
  /** Maximum character tail kept per peer derivation in cross-exam and synthesis prompts (default: 2400). */
  readonly maxDerivationChars?: number;
  /** Optional custom system prompt for the orthogonal synthesizer. */
  readonly synthesizerSystemPrompt?: string;
  /** Optional trace event observer. */
  readonly onEvent?: (event: DeliberationTraceEvent) => void;
  /** Optional clock override for deterministic tests. */
  readonly clock?: () => number;
}

/** Structured result returned by `SocietyDeliberationOrchestrator`. */
export interface DeliberationResult<TAnswer = string> {
  readonly mode: Exclude<DeliberationMode, "auto">;
  readonly route: DeliberationRoute;
  readonly finalAnswer: TAnswer | null;
  readonly finalPatch?: PatchProposal;
  readonly quorumReached: boolean;
  readonly quorumSize: number;
  readonly quorumThreshold: number;
  readonly roundsCompleted: number;
  readonly roundSnapshots: readonly DeliberationRoundSnapshot<TAnswer>[];
  readonly excludedMembers: readonly DeliberationExcludedMember[];
  readonly dissentSummary: string;
  readonly matrix?: PatchCrossTestMatrix;
  readonly policyAuditPassed?: boolean;
  readonly servedModels: readonly string[];
  readonly elapsedMs: number;
  readonly events: readonly DeliberationTraceEvent[];
}

/** Minimal model/family descriptor used by `shouldAutoEnableDeliberation`. */
export interface SocietyDeliberationModelDescriptor {
  readonly id?: string;
  readonly model?: string;
  readonly provider?: string;
  readonly family?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Auto-activation and WeakMap attachment config for `runSocietyTree`. */
export interface SocietyDeliberationAutoOptions {
  /** Explicitly force enable (true) or disable (false); omit for automatic multi-model activation. */
  readonly enabled?: boolean;
  /** Minimum number of distinct models/families required for auto-activation (default: 2). */
  readonly minDistinctModels?: number;
  /** Operating mode hint recorded in telemetry (default: "auto"). */
  readonly mode?: DeliberationMode;
  /** Cross-examination round budget hint recorded in telemetry (default: 1). */
  readonly maxRounds?: number;
  /** Optional quorum threshold override. */
  readonly quorumThreshold?: number;
  /** Reason deliberation was triggered (default: "auto_multimodel" or "explicit"). */
  readonly trigger?: DeliberationTrigger;
}

/** Compact deliberation telemetry attached to `SocietyTreeResult` via WeakMap. */
export interface SocietyDeliberationTelemetry {
  readonly enabled: boolean;
  readonly autoActivated: boolean;
  readonly trigger: DeliberationTrigger;
  readonly mode: DeliberationMode;
  readonly memberCount: number;
  readonly distinctModels: readonly string[];
  readonly distinctFamilies: readonly string[];
  readonly roundsCompleted: number;
  readonly quorumReached: boolean;
  readonly quorumSize?: number;
  readonly quorumThreshold?: number;
  readonly route?: DeliberationRoute;
  readonly eventsEmitted: number;
}

/** Default system prompt for the orthogonal deliberation synthesizer. */
export const OMEGA_SOCIETY_DELIBERATION_SYNTHESIZER_PROMPT =
  "You are an orthogonal Adjudicator and Synthesizer for a multi-agent society deliberation panel. " +
  "All candidate solutions have been anonymized. Do NOT defer to majority popularity alone. " +
  "Audit every assumption, counter-example, boundary condition, and piece of tool evidence, " +
  "resolve all disagreements, and produce the single verified final answer.";

const ABSTENTION_OR_REFUSAL_PATTERNS: readonly RegExp[] = [
  /\b(?:i\s+(?:cannot|can't|am\s+unable\s+to|won't)\s+(?:assist|help|fulfill|comply|provide|complete|answer|verify)\b)/i,
  /\b(?:i\s+apologize,?\s+but\s+i\s+(?:cannot|can't|am\s+unable))\b/i,
  /\b(?:sorry,?\s+(?:but\s+)?i\s+(?:cannot|can't|am\s+unable))\b/i,
  /\b(?:as\s+an\s+ai(?:\s+language\s+model)?,?\s+i\s+(?:cannot|can't|do\s+not\s+have))\b/i,
  /\b(?:insufficient\s+information\s+to\s+(?:answer|determine|conclude))\b/i,
  /\b(?:abstain(?:ing)?\s+from\s+(?:answering|voting|providing))\b/i,
  /\b(?:no\s+final\s+answer\s+(?:possible|available))\b/i,
];

const HIGH_EFFORT_RE = /^(?:high|xhigh|max|maximum)$/i;

/**
 * Returns true when an answer text represents a refusal, safety abstention,
 * or empty non-answer that must never count toward deliberation quorum.
 */
export function isAbstentionOrRefusalAnswer(text: string | null | undefined): boolean {
  if (text === null || text === undefined) {
    return true;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (isProviderRefusalError(trimmed)) {
    return true;
  }
  return ABSTENTION_OR_REFUSAL_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Detects silent reasoning effort drops where a high-effort request completed
 * with `reasoningTokens === 0`, indicating degraded or bypassed reasoning.
 */
export function detectReasoningEffortDrop(sample: ReasoningEffortSample | undefined): boolean {
  if (!sample) {
    return false;
  }
  if (sample.reasoningTokens !== 0) {
    return false;
  }
  if (!sample.requestedEffort) {
    return false;
  }
  return HIGH_EFFORT_RE.test(sample.requestedEffort.trim());
}

/** Infers a canonical model family bucket from a model identifier or explicit family hint. */
export function normalizeModelFamily(model: string, explicitFamily?: string): string {
  if (explicitFamily && explicitFamily.trim().length > 0) {
    return explicitFamily.trim().toLowerCase();
  }
  const normalized = model.trim().toLowerCase();
  if (
    normalized.includes("claude") ||
    normalized.includes("anthropic") ||
    normalized.includes("opus") ||
    normalized.includes("sonnet") ||
    normalized.includes("haiku")
  ) {
    return "anthropic";
  }
  if (
    normalized.includes("gpt") ||
    normalized.includes("openai") ||
    /(?:^|[/:_-])o[134](?:$|[/:_-])/.test(normalized)
  ) {
    return "openai";
  }
  if (normalized.includes("gemini") || normalized.includes("google")) {
    return "google";
  }
  if (normalized.includes("deepseek")) {
    return "deepseek";
  }
  if (normalized.includes("grok") || normalized.includes("xai")) {
    return "xai";
  }
  if (normalized.includes("llama") || normalized.includes("meta")) {
    return "meta";
  }
  if (normalized.includes("qwen")) {
    return "qwen";
  }
  if (normalized.includes("mistral") || normalized.includes("mixtral")) {
    return "mistral";
  }
  const slashIdx = normalized.indexOf("/");
  return slashIdx > 0 ? normalized.slice(0, slashIdx) : normalized || "unknown";
}

function defaultAnswersEqual<TAnswer>(a: TAnswer, b: TAnswer): boolean {
  if (typeof a === "string" && typeof b === "string") {
    return a.trim().toLowerCase() === b.trim().toLowerCase();
  }
  return Object.is(a, b);
}

function defaultQuorumThreshold(memberCount: number): number {
  if (memberCount <= 2) {
    return memberCount;
  }
  return Math.ceil(memberCount / 2);
}

function candidateLabel(index: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  if (index < alphabet.length) {
    return `Candidate ${alphabet[index]}`;
  }
  return `Candidate ${index + 1}`;
}

function extractDescriptorModel(member: SocietyDeliberationModelDescriptor): string | undefined {
  if (typeof member.model === "string" && member.model.trim().length > 0) {
    return member.model.trim();
  }
  const meta = member.metadata;
  if (meta) {
    for (const key of ["model", "modelId", "model_id", "servedModel"]) {
      const value = meta[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
  }
  if (typeof member.family === "string" && member.family.trim().length > 0) {
    return member.family.trim();
  }
  if (meta && typeof meta.family === "string" && meta.family.trim().length > 0) {
    return meta.family.trim();
  }
  return undefined;
}

function extractDescriptorFamily(member: SocietyDeliberationModelDescriptor): string | undefined {
  const explicitFamily =
    typeof member.family === "string" && member.family.trim().length > 0
      ? member.family.trim()
      : member.metadata &&
          typeof member.metadata.family === "string" &&
          member.metadata.family.trim().length > 0
        ? member.metadata.family.trim()
        : undefined;
  const model = extractDescriptorModel(member);
  if (model !== undefined) {
    return normalizeModelFamily(model, explicitFamily);
  }
  return explicitFamily?.toLowerCase();
}

/**
 * Returns true when multi-model society deliberation should auto-activate.
 *
 * Automatically enables when `>= 2` distinct models (or families) are present
 * across the roster unless explicitly opted out via `options.enabled === false`.
 */
export function shouldAutoEnableDeliberation(
  members: readonly SocietyDeliberationModelDescriptor[],
  options?: SocietyDeliberationAutoOptions,
): boolean {
  if (options?.enabled === false) {
    return false;
  }
  if (members.length < 2) {
    return false;
  }
  if (options?.enabled === true) {
    return true;
  }
  const minDistinct = Math.max(2, options?.minDistinctModels ?? 2);
  const distinctModels = new Set<string>();
  const distinctFamilies = new Set<string>();
  for (const member of members) {
    const model = extractDescriptorModel(member);
    if (model !== undefined) {
      distinctModels.add(model.toLowerCase());
    }
    const family = extractDescriptorFamily(member);
    if (family !== undefined) {
      distinctFamilies.add(family);
    }
  }
  return distinctModels.size >= minDistinct || distinctFamilies.size >= minDistinct;
}

/** Summarizes distinct models and families present in a candidate roster. */
export function summarizeDeliberationRoster(
  members: readonly SocietyDeliberationModelDescriptor[],
): { readonly distinctModels: readonly string[]; readonly distinctFamilies: readonly string[] } {
  const models = new Set<string>();
  const families = new Set<string>();
  for (const member of members) {
    const model = extractDescriptorModel(member);
    if (model !== undefined) {
      models.add(model);
    }
    const family = extractDescriptorFamily(member);
    if (family !== undefined) {
      families.add(family);
    }
  }
  return {
    distinctModels: [...models],
    distinctFamilies: [...families],
  };
}

// WeakMap attachments preserve zero-widening compatibility on existing public interfaces.
const deliberationConfigAttachments = new WeakMap<object, SocietyDeliberationAutoOptions>();
const deliberationTelemetryAttachments = new WeakMap<object, SocietyDeliberationTelemetry>();

/**
 * Attaches society deliberation configuration to an options object (such as
 * `RunSocietyTreeOptions`) without widening its public interface.
 */
export function withSocietyDeliberation<TOptions extends object>(
  options: TOptions,
  config: SocietyDeliberationAutoOptions,
): TOptions {
  const next = { ...options };
  deliberationConfigAttachments.set(next, config);
  return next;
}

/** Reads attached society deliberation configuration, if any. */
export function getSocietyDeliberationConfig(
  options: object | undefined,
): SocietyDeliberationAutoOptions | undefined {
  return options === undefined ? undefined : deliberationConfigAttachments.get(options);
}

/** Records society deliberation telemetry on a result object (such as `SocietyTreeResult`). */
export function recordSocietyDeliberationTelemetry(
  target: object,
  telemetry: SocietyDeliberationTelemetry,
): void {
  deliberationTelemetryAttachments.set(target, telemetry);
}

/** Reads society deliberation telemetry attached to a result object, if any. */
export function getSocietyDeliberationTelemetry(
  result: object | undefined,
): SocietyDeliberationTelemetry | undefined {
  return result === undefined ? undefined : deliberationTelemetryAttachments.get(result);
}

interface AnswerCluster<TAnswer> {
  readonly representative: TAnswer;
  readonly memberIds: string[];
}

function classifyExclusion<TAnswer>(
  result: DeliberationMemberResult<TAnswer>,
): DeliberationExclusionReason | undefined {
  if (result.refused || (result.error && isProviderRefusalError(result.error))) {
    return "refusal";
  }
  if (result.error) {
    return "error";
  }
  if (
    detectReasoningEffortDrop({
      ...(result.reasoningTokens !== undefined ? { reasoningTokens: result.reasoningTokens } : {}),
      ...(result.requestedEffort !== undefined ? { requestedEffort: result.requestedEffort } : {}),
      rawText: result.rawText,
    })
  ) {
    return "effort_drop";
  }
  if (result.answer === null || result.answer === undefined) {
    return isAbstentionOrRefusalAnswer(result.rawText) ? "abstention" : "empty";
  }
  if (typeof result.answer === "string") {
    if (result.answer.trim().length === 0) {
      return "empty";
    }
    if (isAbstentionOrRefusalAnswer(result.answer)) {
      return isProviderRefusalError(result.answer) ? "refusal" : "abstention";
    }
  }
  if (result.rawText && isProviderRefusalError(result.rawText)) {
    return "refusal";
  }
  return undefined;
}

function clusterValidAnswers<TAnswer>(
  snapshots: readonly DeliberationMemberSnapshot<TAnswer>[],
  answersEqual: (a: TAnswer, b: TAnswer) => boolean,
): readonly AnswerCluster<TAnswer>[] {
  const clusters: AnswerCluster<TAnswer>[] = [];
  for (const snap of snapshots) {
    if (
      snap.excludedReason !== undefined ||
      snap.result.answer === null ||
      snap.result.answer === undefined
    ) {
      continue;
    }
    const candidate = snap.result.answer;
    const existing = clusters.find((c) => answersEqual(c.representative, candidate));
    if (existing) {
      existing.memberIds.push(snap.memberId);
    } else {
      clusters.push({ representative: candidate, memberIds: [snap.memberId] });
    }
  }
  clusters.sort((a, b) => b.memberIds.length - a.memberIds.length);
  return clusters;
}

function buildAnonymizedClaims<TAnswer>(
  snapshots: readonly DeliberationMemberSnapshot<TAnswer>[],
  maxDerivationChars: number,
  excludeMemberId?: string,
): readonly DeliberationPeerClaim[] {
  const claims: DeliberationPeerClaim[] = [];
  let labelIndex = 0;
  for (const snap of snapshots) {
    if (snap.memberId === excludeMemberId) {
      continue;
    }
    if (
      snap.excludedReason !== undefined ||
      snap.result.answer === null ||
      snap.result.answer === undefined
    ) {
      continue;
    }
    claims.push({
      label: candidateLabel(labelIndex),
      answerSummary: String(snap.result.answer),
      derivationTail: (snap.result.rawText || "").slice(-maxDerivationChars),
      ...(snap.result.evidence !== undefined ? { evidence: snap.result.evidence } : {}),
    });
    labelIndex += 1;
  }
  return claims;
}

function buildCrossExamPrompt(taskPrompt: string, peers: readonly DeliberationPeerClaim[]): string {
  const peerBlocks = peers
    .map(
      (p) =>
        `=== ${p.label} (answer: ${p.answerSummary}) ===\n${p.derivationTail}` +
        (p.evidence && p.evidence.length > 0 ? `\nEvidence: ${p.evidence.join("; ")}` : ""),
    )
    .join("\n\n");
  return (
    `=== TASK ===\n${taskPrompt}\n\n` +
    "Review the anonymized peer solutions below. Independently verify or falsify each claim, " +
    "identify any flaw or overlooked edge case, and return your refined final answer.\n\n" +
    peerBlocks
  );
}

function buildDissentSummary<TAnswer>(
  clusters: readonly AnswerCluster<TAnswer>[],
  excluded: readonly DeliberationExcludedMember[],
): string {
  const parts: string[] = [];
  if (clusters.length === 0) {
    parts.push("No valid candidate answers survived quality gating.");
  } else {
    parts.push(
      clusters
        .map(
          (c, idx) =>
            `${candidateLabel(idx)} (${c.memberIds.length} votes): ${String(c.representative)}`,
        )
        .join(" | "),
    );
  }
  if (excluded.length > 0) {
    parts.push(
      `Excluded (${excluded.length}): ${excluded.map((e) => `${e.memberId}@r${e.round}=${e.reason}`).join(", ")}`,
    );
  }
  return parts.join(" ; ");
}

function buildSynthesizerUserPrompt(
  taskPrompt: string,
  claims: readonly DeliberationPeerClaim[],
  dissentSummary: string,
): string {
  const claimBlocks = claims
    .map((c) => `=== ${c.label} (answer: ${c.answerSummary}) ===\n${c.derivationTail}`)
    .join("\n\n");
  return (
    `=== TASK ===\n${taskPrompt}\n\n` +
    `=== DISSENT SUMMARY ===\n${dissentSummary}\n\n` +
    `${claimBlocks}\n\n` +
    "Critically audit all anonymized candidates and return the single verified final answer."
  );
}

async function runMemberSafely<TAnswer>(
  member: DeliberationMember<TAnswer>,
  input: DeliberationRoundInput,
): Promise<DeliberationMemberResult<TAnswer>> {
  try {
    const res = await member.run(input);
    const refused = Boolean(res.refused || (res.error && isProviderRefusalError(res.error)));
    return { ...res, refused };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      answer: null,
      rawText: "",
      refused: isProviderRefusalError(error),
      error: message,
    };
  }
}

async function runSynthesizerSafely<TAnswer>(
  fn: DeliberationSynthesizerFn<TAnswer>,
  input: DeliberationSynthesizerInput<TAnswer>,
): Promise<DeliberationMemberResult<TAnswer>> {
  try {
    const res = await fn(input);
    const refused = Boolean(res.refused || (res.error && isProviderRefusalError(res.error)));
    return { ...res, refused };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      answer: null,
      rawText: "",
      refused: isProviderRefusalError(error),
      error: message,
    };
  }
}

/**
 * Generalized N-agent society deliberation orchestrator supporting both
 * `answer` mode (quality-gated quorum, anonymized peer cross-exam, orthogonal
 * adjudication) and `patch` mode (parallel build proposals, N x N adversarial
 * cross-testing matrix, policy pre-mutation verification, and patch synthesis).
 */
export class SocietyDeliberationOrchestrator<TAnswer = string> {
  private readonly options: SocietyDeliberationOptions<TAnswer>;
  private readonly answersEqual: (a: TAnswer, b: TAnswer) => boolean;
  private readonly maxRounds: number;
  private readonly maxDerivationChars: number;
  private readonly clock: () => number;

  constructor(options: SocietyDeliberationOptions<TAnswer>) {
    this.options = options;
    this.answersEqual = options.answersEqual ?? defaultAnswersEqual;
    this.maxRounds = Math.max(0, options.maxRounds ?? 1);
    this.maxDerivationChars = Math.max(256, options.maxDerivationChars ?? 2400);
    this.clock = options.clock ?? Date.now;
  }

  /**
   * Executes N-agent `answer` deliberation:
   * Stage 1 clean-room parallel solve -> Stage 2 quality-gated quorum fast-path ->
   * Stage 3 anonymized peer cross-examination -> Stage 4 orthogonal synthesis.
   */
  async deliberateAnswer(input: {
    readonly prompt: string;
    readonly systemPrompt?: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): Promise<DeliberationResult<TAnswer>> {
    const members = this.options.members ?? [];
    if (members.length < 2) {
      throw new RangeError(
        "SocietyDeliberationOrchestrator.deliberateAnswer requires at least 2 members.",
      );
    }

    const startedAt = this.clock();
    const quorumThreshold = Math.min(
      members.length,
      Math.max(1, this.options.quorumThreshold ?? defaultQuorumThreshold(members.length)),
    );
    const distinctModelCount = new Set(members.map((m) => m.model.toLowerCase())).size;
    const events: DeliberationTraceEvent[] = [];
    const emit = (event: DeliberationTraceEvent): void => {
      events.push(event);
      this.options.onEvent?.(event);
    };

    emit({
      subtype: "society.deliberation.started",
      mode: "answer",
      memberCount: members.length,
      distinctModelCount,
      quorumThreshold,
    });

    const roundSnapshots: DeliberationRoundSnapshot<TAnswer>[] = [];
    const excludedMembers: DeliberationExcludedMember[] = [];
    const servedModels = new Set<string>();

    // Stage 1: Clean-room independent parallel solve (round 0)
    const runRound = async (
      round: number,
      prevSnapshots?: readonly DeliberationMemberSnapshot<TAnswer>[],
    ): Promise<{
      snapshot: DeliberationRoundSnapshot<TAnswer>;
      clusters: readonly AnswerCluster<TAnswer>[];
    }> => {
      const results = await Promise.all(
        members.map(async (member) => {
          const anonymizedPeers =
            round >= 1 && prevSnapshots
              ? buildAnonymizedClaims(prevSnapshots, this.maxDerivationChars, member.id)
              : undefined;
          const crossExamPrompt =
            anonymizedPeers && anonymizedPeers.length > 0
              ? buildCrossExamPrompt(input.prompt, anonymizedPeers)
              : undefined;
          const res = await runMemberSafely(member, {
            prompt: input.prompt,
            ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
            round,
            ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
            ...(anonymizedPeers !== undefined ? { anonymizedPeers } : {}),
            ...(crossExamPrompt !== undefined ? { crossExamPrompt } : {}),
          });
          if (res.servedModel) {
            servedModels.add(res.servedModel);
          } else {
            servedModels.add(member.model);
          }
          const excludedReason = classifyExclusion(res);
          if (excludedReason !== undefined) {
            excludedMembers.push({ memberId: member.id, round, reason: excludedReason });
          }
          const snap: DeliberationMemberSnapshot<TAnswer> = {
            memberId: member.id,
            model: member.model,
            family: normalizeModelFamily(member.model, member.family),
            ...(member.role !== undefined ? { role: member.role } : {}),
            result: res,
            ...(excludedReason !== undefined ? { excludedReason } : {}),
          };
          return snap;
        }),
      );

      const clusters = clusterValidAnswers(results, this.answersEqual);
      const topClusterSize = clusters[0]?.memberIds.length ?? 0;
      const quorumReached = topClusterSize >= quorumThreshold;
      const snapshot: DeliberationRoundSnapshot<TAnswer> = {
        round,
        members: results,
        quorumReached,
        quorumSize: topClusterSize,
        quorumThreshold,
      };
      roundSnapshots.push(snapshot);
      return { snapshot, clusters };
    };

    let { snapshot: latestSnapshot, clusters: latestClusters } = await runRound(0);

    // Stage 2: Quality-gated quorum fast-path
    if (latestSnapshot.quorumReached && latestClusters[0]) {
      emit({
        subtype: "society.deliberation.quorum",
        mode: "answer",
        memberCount: members.length,
        distinctModelCount,
        round: 0,
        quorumSize: latestSnapshot.quorumSize,
        quorumThreshold,
        route: "quorum_fastpath",
        excludedCount: excludedMembers.length,
      });
      return {
        mode: "answer",
        route: "quorum_fastpath",
        finalAnswer: latestClusters[0].representative,
        quorumReached: true,
        quorumSize: latestSnapshot.quorumSize,
        quorumThreshold,
        roundsCompleted: 1,
        roundSnapshots,
        excludedMembers,
        dissentSummary: buildDissentSummary(latestClusters, excludedMembers),
        servedModels: [...servedModels],
        elapsedMs: Math.max(0, this.clock() - startedAt),
        events,
      };
    }

    // Stage 3: Anonymized peer cross-examination (1..maxRounds)
    for (let r = 1; r <= this.maxRounds; r += 1) {
      const next = await runRound(r, latestSnapshot.members);
      latestSnapshot = next.snapshot;
      latestClusters = next.clusters;
      emit({
        subtype: "society.deliberation.round",
        mode: "answer",
        memberCount: members.length,
        distinctModelCount,
        round: r,
        quorumSize: latestSnapshot.quorumSize,
        quorumThreshold,
        excludedCount: excludedMembers.filter((e) => e.round === r).length,
      });
      if (latestSnapshot.quorumReached && latestClusters[0]) {
        emit({
          subtype: "society.deliberation.quorum",
          mode: "answer",
          memberCount: members.length,
          distinctModelCount,
          round: r,
          quorumSize: latestSnapshot.quorumSize,
          quorumThreshold,
          route: "peer_refined",
          excludedCount: excludedMembers.length,
        });
        return {
          mode: "answer",
          route: "peer_refined",
          finalAnswer: latestClusters[0].representative,
          quorumReached: true,
          quorumSize: latestSnapshot.quorumSize,
          quorumThreshold,
          roundsCompleted: roundSnapshots.length,
          roundSnapshots,
          excludedMembers,
          dissentSummary: buildDissentSummary(latestClusters, excludedMembers),
          servedModels: [...servedModels],
          elapsedMs: Math.max(0, this.clock() - startedAt),
          events,
        };
      }
    }

    // Stage 4: Orthogonal adjudication / synthesis
    const dissentSummary = buildDissentSummary(latestClusters, excludedMembers);
    const anonymizedClaims = buildAnonymizedClaims(latestSnapshot.members, this.maxDerivationChars);
    const synthesizerSystemPrompt =
      this.options.synthesizerSystemPrompt ?? OMEGA_SOCIETY_DELIBERATION_SYNTHESIZER_PROMPT;
    const synthesizerUserPrompt = buildSynthesizerUserPrompt(
      input.prompt,
      anonymizedClaims,
      dissentSummary,
    );

    if (this.options.synthesizer) {
      const synthInput: DeliberationSynthesizerInput<TAnswer> = {
        prompt: input.prompt,
        ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
        rounds: roundSnapshots,
        anonymizedClaims,
        dissentSummary,
        synthesizerSystemPrompt,
        synthesizerUserPrompt,
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      };
      let synthResult = await runSynthesizerSafely(this.options.synthesizer, synthInput);
      if (
        (synthResult.refused || classifyExclusion(synthResult) !== undefined) &&
        this.options.fallbackSynthesizer
      ) {
        synthResult = await runSynthesizerSafely(this.options.fallbackSynthesizer, synthInput);
      }
      if (synthResult.servedModel) {
        servedModels.add(synthResult.servedModel);
      }
      if (classifyExclusion(synthResult) === undefined && synthResult.answer !== null) {
        emit({
          subtype: "society.deliberation.synthesized",
          mode: "answer",
          memberCount: members.length,
          distinctModelCount,
          round: roundSnapshots.length - 1,
          quorumSize: latestSnapshot.quorumSize,
          quorumThreshold,
          route: "synthesized",
          excludedCount: excludedMembers.length,
        });
        return {
          mode: "answer",
          route: "synthesized",
          finalAnswer: synthResult.answer,
          quorumReached: false,
          quorumSize: latestSnapshot.quorumSize,
          quorumThreshold,
          roundsCompleted: roundSnapshots.length,
          roundSnapshots,
          excludedMembers,
          dissentSummary,
          servedModels: [...servedModels],
          elapsedMs: Math.max(0, this.clock() - startedAt),
          events,
        };
      }
    }

    return {
      mode: "answer",
      route: "unresolved",
      finalAnswer: latestClusters[0]?.representative ?? null,
      quorumReached: false,
      quorumSize: latestSnapshot.quorumSize,
      quorumThreshold,
      roundsCompleted: roundSnapshots.length,
      roundSnapshots,
      excludedMembers,
      dissentSummary,
      servedModels: [...servedModels],
      elapsedMs: Math.max(0, this.clock() - startedAt),
      events,
    };
  }

  /**
   * Executes N-agent `patch` deliberation:
   * Stage 1 parallel patch proposals -> Stage 2 N x N adversarial cross-testing
   * matrix -> Stage 3 policy-verified fast-path or best-of-breed patch synthesis.
   */
  async deliberatePatch(input: {
    readonly prompt: string;
    readonly strategy?: PatchBuildStrategy;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): Promise<DeliberationResult<string>> {
    const patchMembers = this.options.patchMembers ?? [];
    if (patchMembers.length < 2) {
      throw new RangeError(
        "SocietyDeliberationOrchestrator.deliberatePatch requires at least 2 patchMembers.",
      );
    }
    if (!this.options.runPatchTest) {
      throw new TypeError(
        "SocietyDeliberationOrchestrator.deliberatePatch requires options.runPatchTest.",
      );
    }

    const startedAt = this.clock();
    const strategy = input.strategy ?? "isolated_proposals";
    const distinctModelCount = new Set(patchMembers.map((m) => m.model.toLowerCase())).size;
    const events: DeliberationTraceEvent[] = [];
    const emit = (event: DeliberationTraceEvent): void => {
      events.push(event);
      this.options.onEvent?.(event);
    };

    emit({
      subtype: "society.deliberation.started",
      mode: "patch",
      memberCount: patchMembers.length,
      distinctModelCount,
      details: { strategy },
    });

    const excludedMembers: DeliberationExcludedMember[] = [];
    const servedModels = new Set<string>();

    // Stage 1: Parallel patch proposals
    const rawProposals = await Promise.all(
      patchMembers.map(async (member): Promise<PatchProposal> => {
        servedModels.add(member.model);
        const family = normalizeModelFamily(member.model, member.family);
        try {
          const proposed = await member.proposePatch({
            prompt: input.prompt,
            strategy,
            ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
          });
          return {
            memberId: member.id,
            model: member.model,
            family,
            ...proposed,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            memberId: member.id,
            model: member.model,
            family,
            diff: "",
            refused: isProviderRefusalError(error),
            error: message,
          };
        }
      }),
    );

    const validProposals: PatchProposal[] = [];
    for (const proposal of rawProposals) {
      if (proposal.refused || (proposal.error && isProviderRefusalError(proposal.error))) {
        excludedMembers.push({ memberId: proposal.memberId, round: 0, reason: "refusal" });
      } else if (proposal.error) {
        excludedMembers.push({ memberId: proposal.memberId, round: 0, reason: "error" });
      } else if (proposal.diff.trim().length === 0) {
        excludedMembers.push({ memberId: proposal.memberId, round: 0, reason: "empty" });
      } else {
        validProposals.push(proposal);
      }
    }

    if (validProposals.length === 0) {
      return {
        mode: "patch",
        route: "unresolved",
        finalAnswer: null,
        quorumReached: false,
        quorumSize: 0,
        quorumThreshold: patchMembers.length,
        roundsCompleted: 1,
        roundSnapshots: [],
        excludedMembers,
        dissentSummary: "No valid patch proposals produced.",
        servedModels: [...servedModels],
        elapsedMs: Math.max(0, this.clock() - startedAt),
        events,
      };
    }

    // Stage 2: N x N adversarial cross-testing matrix
    const runPatchTest = this.options.runPatchTest;
    const cells: PatchCrossTestCell[] = [];
    const passMatrix: boolean[][] = validProposals.map(() => []);
    await Promise.all(
      validProposals.map(async (patch, pIdx) => {
        const row = await Promise.all(
          validProposals.map(async (testOwner) => {
            const outcome = await runPatchTest(patch, testOwner);
            const cell: PatchCrossTestCell = {
              patchMemberId: patch.memberId,
              testMemberId: testOwner.memberId,
              passed: outcome.passed,
              ...(outcome.failingCases !== undefined ? { failingCases: outcome.failingCases } : {}),
              ...(outcome.output !== undefined ? { output: outcome.output } : {}),
            };
            cells.push(cell);
            return outcome.passed;
          }),
        );
        passMatrix[pIdx] = row;
      }),
    );

    const passRatesByPatch: Record<string, number> = {};
    let bestPatchMemberId: string | null = null;
    let bestPassRate = -1;
    for (let i = 0; i < validProposals.length; i += 1) {
      const proposal = validProposals[i];
      const row = passMatrix[i] ?? [];
      const passedCount = row.filter(Boolean).length;
      const rate = row.length > 0 ? passedCount / row.length : 0;
      if (proposal) {
        passRatesByPatch[proposal.memberId] = rate;
        if (rate > bestPassRate) {
          bestPassRate = rate;
          bestPatchMemberId = proposal.memberId;
        }
      }
    }

    const matrix: PatchCrossTestMatrix = {
      patchMemberIds: validProposals.map((p) => p.memberId),
      testMemberIds: validProposals.map((p) => p.memberId),
      passMatrix,
      cells,
      passRatesByPatch,
      bestPatchMemberId,
    };

    emit({
      subtype: "society.deliberation.matrix",
      mode: "patch",
      memberCount: patchMembers.length,
      distinctModelCount,
      details: {
        validProposalCount: validProposals.length,
        bestPatchMemberId,
        bestPassRate,
      },
    });

    const auditPatchPolicy = async (candidate: PatchProposal): Promise<boolean> => {
      if (!this.options.policyVerifier) {
        return true;
      }
      const audit = await this.options.policyVerifier.auditMutation({
        toolName: "society_deliberation_patch",
        args: {
          memberId: candidate.memberId,
          filesTouched: candidate.filesTouched ?? [],
          diff: candidate.diff,
          summary: candidate.summary ?? `Apply patch from ${candidate.memberId}`,
        },
      });
      return audit.allowed;
    };

    // Stage 3A: Fast-path winner if a candidate passes 100% of all peer test suites + policy audit
    const unanimousCandidates = validProposals.filter(
      (p) => (passRatesByPatch[p.memberId] ?? 0) === 1,
    );
    for (const candidate of unanimousCandidates) {
      const policyAuditPassed = await auditPatchPolicy(candidate);
      if (policyAuditPassed) {
        emit({
          subtype: "society.deliberation.quorum",
          mode: "patch",
          memberCount: patchMembers.length,
          distinctModelCount,
          quorumSize: validProposals.length,
          quorumThreshold: validProposals.length,
          route: "patch_fastpath",
          excludedCount: excludedMembers.length,
        });
        return {
          mode: "patch",
          route: "patch_fastpath",
          finalAnswer: candidate.diff,
          finalPatch: candidate,
          quorumReached: true,
          quorumSize: validProposals.length,
          quorumThreshold: validProposals.length,
          roundsCompleted: 1,
          roundSnapshots: [],
          excludedMembers,
          dissentSummary: `Patch ${candidate.memberId} passed 100% of peer suites (${validProposals.length}/${validProposals.length}).`,
          matrix,
          policyAuditPassed,
          servedModels: [...servedModels],
          elapsedMs: Math.max(0, this.clock() - startedAt),
          events,
        };
      }
    }

    // Stage 3B: Best-of-breed patch synthesis + full peer suite re-verification
    if (this.options.patchSynthesizer) {
      const synthesizedRaw = await this.options.patchSynthesizer({
        prompt: input.prompt,
        proposals: validProposals,
        matrix,
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      });
      const synthesizedPatch: PatchProposal = {
        memberId: synthesizedRaw.memberId ?? "synthesizer",
        model: synthesizedRaw.model ?? "synthesizer",
        family: normalizeModelFamily(synthesizedRaw.model ?? "synthesizer", synthesizedRaw.family),
        diff: synthesizedRaw.diff,
        ...(synthesizedRaw.summary !== undefined ? { summary: synthesizedRaw.summary } : {}),
        ...(synthesizedRaw.filesTouched !== undefined
          ? { filesTouched: synthesizedRaw.filesTouched }
          : {}),
      };
      servedModels.add(synthesizedPatch.model);

      if (synthesizedPatch.diff.trim().length > 0) {
        const reverifyResults = await Promise.all(
          validProposals.map((testOwner) => runPatchTest(synthesizedPatch, testOwner)),
        );
        const passedSuites = reverifyResults.filter((r) => r.passed).length;
        const allSuitesPassed = passedSuites === validProposals.length;
        const policyAuditPassed = await auditPatchPolicy(synthesizedPatch);

        if (allSuitesPassed && policyAuditPassed) {
          emit({
            subtype: "society.deliberation.synthesized",
            mode: "patch",
            memberCount: patchMembers.length,
            distinctModelCount,
            quorumSize: passedSuites,
            quorumThreshold: validProposals.length,
            route: "patch_synthesized",
            excludedCount: excludedMembers.length,
          });
          return {
            mode: "patch",
            route: "patch_synthesized",
            finalAnswer: synthesizedPatch.diff,
            finalPatch: synthesizedPatch,
            quorumReached: true,
            quorumSize: passedSuites,
            quorumThreshold: validProposals.length,
            roundsCompleted: 2,
            roundSnapshots: [],
            excludedMembers,
            dissentSummary: `Synthesized patch passed ${passedSuites}/${validProposals.length} peer suites.`,
            matrix,
            policyAuditPassed,
            servedModels: [...servedModels],
            elapsedMs: Math.max(0, this.clock() - startedAt),
            events,
          };
        }
      }
    }

    const bestProposal =
      bestPatchMemberId !== null
        ? validProposals.find((p) => p.memberId === bestPatchMemberId)
        : undefined;
    return {
      mode: "patch",
      route: "unresolved",
      finalAnswer: bestProposal?.diff ?? null,
      ...(bestProposal !== undefined ? { finalPatch: bestProposal } : {}),
      quorumReached: false,
      quorumSize: Math.round(bestPassRate * validProposals.length),
      quorumThreshold: validProposals.length,
      roundsCompleted: 1,
      roundSnapshots: [],
      excludedMembers,
      dissentSummary: `No patch passed all ${validProposals.length} peer suites (best=${bestPatchMemberId ?? "none"} at ${Math.round(bestPassRate * 100)}%).`,
      matrix,
      policyAuditPassed: false,
      servedModels: [...servedModels],
      elapsedMs: Math.max(0, this.clock() - startedAt),
      events,
    };
  }
}

/** Creates a `SocietyDeliberationOrchestrator` instance. */
export function createSocietyDeliberationOrchestrator<TAnswer = string>(
  options: SocietyDeliberationOptions<TAnswer>,
): SocietyDeliberationOrchestrator<TAnswer> {
  return new SocietyDeliberationOrchestrator<TAnswer>(options);
}
