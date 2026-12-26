/**
 * Dual-family (2- or 3-lead) parallel consensus orchestrator with automatic
 * cross-family provider-refusal fallback, abstention/refusal consensus guard,
 * reasoning effort-drop watchdog, zero-anchor blind verification, primary-source
 * evidence gating, deterministic output contract validation, and fresh-context
 * adversarial falsifier tribunal.
 */

import type { EvidenceProof } from "./evidence-ledger.js";
import {
  extractOutputContract,
  validateOutputContract,
  type OutputContractValidationResult,
} from "./output-contract-guard.js";

/** Routing path taken by DualFamilyTribunalOrchestrator to produce a final answer. */
export type TribunalRoute =
  | "consensus"
  | "evidence_gate"
  | "blind_verified"
  | "lead_a_fallback"
  | "lead_b_fallback"
  | "lead_c_fallback"
  | "tribunal"
  | "tribunal_fallback"
  | "unresolved";

/** Zero-anchor blind verification trigger policy. */
export type BlindVerifyMode = "off" | "on_disagreement" | "always";

/** Candidate answer and provenance returned by an individual solver or adjudicator. */
export interface SolverCandidateResult<TAnswer> {
  readonly answer: TAnswer | null;
  readonly rawText: string;
  readonly servedModel?: string;
  readonly refused?: boolean;
  readonly error?: string;
  /** Optional reasoning token count for silent effort-drop detection. */
  readonly reasoningTokens?: number;
  /** Optional primary-source evidence proof used by the evidence gate. */
  readonly evidence?: EvidenceProof | undefined;
}

/** Task payload passed to dual-family solvers and the adversarial tribunal. */
export interface TribunalTaskInput {
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Inputs provided to the fresh-context adversarial falsifier tribunal. */
export interface TribunalAdjudicationInput<TAnswer> {
  readonly task: TribunalTaskInput;
  readonly leadA: SolverCandidateResult<TAnswer>;
  readonly leadB: SolverCandidateResult<TAnswer>;
  readonly leadC?: SolverCandidateResult<TAnswer> | undefined;
  readonly tribunalSystemPrompt: string;
  readonly tribunalUserPrompt: string;
}

/** Asynchronous solver function representing one independent model family. */
export type TribunalSolverFn<TAnswer> = (
  task: TribunalTaskInput,
) => Promise<SolverCandidateResult<TAnswer>>;

/** Asynchronous adjudicator function resolving solver disagreements. */
export type TribunalAdjudicatorFn<TAnswer> = (
  input: TribunalAdjudicationInput<TAnswer>,
) => Promise<SolverCandidateResult<TAnswer>>;

/** Configuration options for DualFamilyTribunalOrchestrator. */
export interface DualFamilyTribunalOptions<TAnswer> {
  readonly leadA: TribunalSolverFn<TAnswer>;
  readonly leadB: TribunalSolverFn<TAnswer>;
  /** Optional third independent model-family lead for 3-model ensemble consensus. */
  readonly leadC?: TribunalSolverFn<TAnswer> | undefined;
  /** Primary fresh-context adversarial falsifier adjudicator (invoked on disagreement). */
  readonly primaryTribunal: TribunalAdjudicatorFn<TAnswer>;
  /** Alternate model-family adjudicator used automatically if primaryTribunal hits a provider refusal. */
  readonly fallbackTribunal?: TribunalAdjudicatorFn<TAnswer> | undefined;
  /** Equality predicate for consensus detection (default: strict Object.is / trimmed case-insensitive strings). */
  readonly answersEqual?: (a: TAnswer, b: TAnswer) => boolean;
  /** Predicate rejecting abstention/refusal answers from fast-path consensus (default: isAbstentionOrRefusalAnswer). */
  readonly isAbstentionAnswer?: (answer: TAnswer) => boolean;
  /** Optional custom tribunal system prompt. */
  readonly tribunalSystemPrompt?: string;
  /** Maximum character tail kept from each solver derivation when building the tribunal prompt (default: 3500). */
  readonly maxDerivationChars?: number;
  /**
   * When true, a non-refusal single-lead error still invokes the tribunal to verify the
   * surviving lead's answer. When false (default), falls back to the surviving lead.
   */
  readonly invokeTribunalOnSingleLeadError?: boolean;
  /** Optional zero-anchor blind verifier invoked with raw task input only (no candidate answers). */
  readonly blindVerifier?: TribunalSolverFn<TAnswer> | undefined;
  /** Controls when `blindVerifier` runs (default: "off" unless `blindVerifier` is provided -> "on_disagreement"). */
  readonly blindVerifyMode?: BlindVerifyMode | undefined;
  /** When true, a unique PROVEN_100 primary-source candidate cannot be overturned by HIGH/UNCERTAIN votes. */
  readonly evidenceGate?: boolean | undefined;
  /** When true, validates string final answers against prompt formatting directives before returning. */
  readonly outputContractGuard?: boolean | undefined;
}

/** Structured result and provenance returned by DualFamilyTribunalOrchestrator. */
export interface DualFamilyTribunalResult<TAnswer> {
  readonly finalAnswer: TAnswer | null;
  readonly route: TribunalRoute;
  readonly leadA: SolverCandidateResult<TAnswer>;
  readonly leadB: SolverCandidateResult<TAnswer>;
  readonly leadC?: SolverCandidateResult<TAnswer> | undefined;
  readonly blindCandidate?: SolverCandidateResult<TAnswer> | undefined;
  readonly tribunal?: SolverCandidateResult<TAnswer> | undefined;
  readonly outputContractValidation?: OutputContractValidationResult | undefined;
  readonly rescuedRefusalFrom: "lead_a" | "lead_b" | "lead_c" | null;
  /** True when leads agreed only on an abstention/refusal string and consensus was blocked. */
  readonly abstentionBlockedConsensus: boolean;
  readonly tribunalFallbackUsed: boolean;
  readonly servedModels: readonly string[];
  readonly elapsedMs: number;
}

/** Inputs for detecting silent reasoning effort drops on high-effort model calls. */
export interface ReasoningEffortDropInput {
  readonly requestedEffort?: string | undefined;
  readonly reasoningTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
}

/** Result returned by detectReasoningEffortDrop. */
export interface ReasoningEffortDropSignal {
  readonly dropped: boolean;
  readonly reason: string;
}

/** System prompt for the fresh-context adversarial falsifier tribunal. */
export const OMEGA_ADVERSARIAL_TRIBUNAL_SYSTEM_PROMPT =
  "You are a fresh-context Adversarial Falsifier Tribunal adjudicating a disagreement between independent solvers. " +
  "Do NOT defer to any solver by authority. Actively try to FALSIFY ALL derivations by checking every assumption, " +
  "sign, boundary condition, unit, theorem, and edge case independently, then state the verified final answer.";

const PROVIDER_REFUSAL_RE =
  /\b(?:refusal|content[_\s-]?filter|safety[_\s-]?policy|policy[_\s-]?violation|content\s+policy|blocked\s+by\s+safety|cannot\s+assist\s+with\s+that|safety\s+classifier|moderation[_\s-]?blocked)\b/i;

const ABSTENTION_PHRASES: readonly string[] = [
  "unable to determine",
  "cannot be determined",
  "can't be determined",
  "cannot determine",
  "can't determine",
  "cannot answer",
  "can't answer",
  "not enough information",
  "insufficient information",
  "i cannot assist",
  "i can't assist",
  "i am unable to",
  "i'm unable to",
  "no answer available",
  "unknown / unable",
];

const HIGH_EFFORT_LEVELS = new Set(["high", "xhigh", "max"]);

/** Returns true when an error or message indicates an upstream provider safety or policy refusal. */
export function isProviderRefusalError(error: unknown): boolean {
  if (!error) {
    return false;
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : typeof error === "object" && "message" in error
          ? String((error as { message?: unknown }).message ?? "")
          : String(error);
  return PROVIDER_REFUSAL_RE.test(message);
}

/**
 * Returns true when a candidate answer is an empty string, abstention, or refusal
 * phrase that must never short-circuit into fast-path consensus.
 */
export function isAbstentionOrRefusalAnswer(answer: unknown): boolean {
  if (answer === null || answer === undefined) {
    return true;
  }
  if (typeof answer !== "string") {
    return false;
  }
  const normalized = answer.replace(/\s+/g, " ").trim().toLowerCase();
  if (normalized.length === 0) {
    return true;
  }
  if (PROVIDER_REFUSAL_RE.test(normalized)) {
    return true;
  }
  for (const phrase of ABSTENTION_PHRASES) {
    if (normalized.includes(phrase)) {
      return true;
    }
  }
  return false;
}

/**
 * Detects silent reasoning effort drops where a high/xhigh/max reasoning request
 * returned zero reasoning tokens.
 */
export function detectReasoningEffortDrop(
  input: ReasoningEffortDropInput,
): ReasoningEffortDropSignal {
  const effort = (input.requestedEffort ?? "").trim().toLowerCase();
  if (!HIGH_EFFORT_LEVELS.has(effort)) {
    return { dropped: false, reason: "requested effort is not high-reasoning" };
  }
  if (typeof input.reasoningTokens === "number" && input.reasoningTokens === 0) {
    return {
      dropped: true,
      reason: `Silent reasoning effort drop detected: requested effort "${effort}" returned reasoning_tokens=0.`,
    };
  }
  return { dropped: false, reason: "reasoning tokens present or unreported" };
}

function defaultAnswersEqual<TAnswer>(a: TAnswer, b: TAnswer): boolean {
  if (typeof a === "string" && typeof b === "string") {
    return a.trim().toLowerCase() === b.trim().toLowerCase();
  }
  return Object.is(a, b);
}

/** Builds the adjudication prompt comparing all candidate solver derivations. */
export function buildTribunalUserPrompt<TAnswer>(
  taskPrompt: string,
  leadA: SolverCandidateResult<TAnswer>,
  leadB: SolverCandidateResult<TAnswer>,
  maxDerivationChars = 3500,
  leadC?: SolverCandidateResult<TAnswer>,
): string {
  const tailA = (leadA.rawText || "").slice(-maxDerivationChars);
  const tailB = (leadB.rawText || "").slice(-maxDerivationChars);
  let body =
    `=== PROBLEM ===\n${taskPrompt}\n\n` +
    `=== SOLVER A (answer: ${String(leadA.answer)}) ===\n${tailA}\n\n` +
    `=== SOLVER B (answer: ${String(leadB.answer)}) ===\n${tailB}\n\n`;
  if (leadC !== undefined) {
    const tailC = (leadC.rawText || "").slice(-maxDerivationChars);
    body += `=== SOLVER C (answer: ${String(leadC.answer)}) ===\n${tailC}\n\n`;
  }
  return (
    body +
    "Independently verify and falsify all solutions, identify the exact error in any wrong derivation, and state the verified final answer."
  );
}

async function runSolverSafely<TAnswer>(
  fn: TribunalSolverFn<TAnswer>,
  task: TribunalTaskInput,
): Promise<SolverCandidateResult<TAnswer>> {
  try {
    const result = await fn(task);
    const refused = Boolean(
      result.refused || (result.error && isProviderRefusalError(result.error)),
    );
    return {
      ...result,
      refused,
    };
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

async function runAdjudicatorSafely<TAnswer>(
  fn: TribunalAdjudicatorFn<TAnswer>,
  input: TribunalAdjudicationInput<TAnswer>,
): Promise<SolverCandidateResult<TAnswer>> {
  try {
    const result = await fn(input);
    const refused = Boolean(
      result.refused || (result.error && isProviderRefusalError(result.error)),
    );
    return {
      ...result,
      refused,
    };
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

function collectServedModels<TAnswer>(
  ...results: Array<SolverCandidateResult<TAnswer> | undefined>
): string[] {
  const unique = new Set<string>();
  for (const res of results) {
    if (res?.servedModel?.trim()) {
      unique.add(res.servedModel.trim());
    }
  }
  return Array.from(unique);
}

/** Runs two or three independent model-family solvers in parallel with consensus fast-path, abstention guard, cross-family refusal fallback, and fresh-context adversarial adjudication. */
export class DualFamilyTribunalOrchestrator<TAnswer> {
  private readonly leadA: TribunalSolverFn<TAnswer>;
  private readonly leadB: TribunalSolverFn<TAnswer>;
  private readonly leadC: TribunalSolverFn<TAnswer> | undefined;
  private readonly primaryTribunal: TribunalAdjudicatorFn<TAnswer>;
  private readonly fallbackTribunal: TribunalAdjudicatorFn<TAnswer> | undefined;
  private readonly answersEqual: (a: TAnswer, b: TAnswer) => boolean;
  private readonly isAbstentionAnswer: (answer: TAnswer) => boolean;
  private readonly tribunalSystemPrompt: string;
  private readonly maxDerivationChars: number;
  private readonly invokeTribunalOnSingleLeadError: boolean;
  private readonly blindVerifier: TribunalSolverFn<TAnswer> | undefined;
  private readonly blindVerifyMode: BlindVerifyMode;
  private readonly evidenceGate: boolean;
  private readonly outputContractGuard: boolean;

  constructor(options: DualFamilyTribunalOptions<TAnswer>) {
    this.leadA = options.leadA;
    this.leadB = options.leadB;
    this.leadC = options.leadC;
    this.primaryTribunal = options.primaryTribunal;
    this.fallbackTribunal = options.fallbackTribunal;
    this.answersEqual = options.answersEqual ?? defaultAnswersEqual;
    this.isAbstentionAnswer =
      options.isAbstentionAnswer ?? ((ans) => isAbstentionOrRefusalAnswer(ans));
    this.tribunalSystemPrompt =
      options.tribunalSystemPrompt ?? OMEGA_ADVERSARIAL_TRIBUNAL_SYSTEM_PROMPT;
    this.maxDerivationChars = options.maxDerivationChars ?? 3500;
    this.invokeTribunalOnSingleLeadError = options.invokeTribunalOnSingleLeadError ?? false;
    this.blindVerifier = options.blindVerifier;
    this.blindVerifyMode =
      options.blindVerifyMode ?? (options.blindVerifier !== undefined ? "on_disagreement" : "off");
    this.evidenceGate = options.evidenceGate ?? false;
    this.outputContractGuard = options.outputContractGuard ?? false;
  }

  private finalizeOutput(
    task: TribunalTaskInput,
    result: DualFamilyTribunalResult<TAnswer>,
  ): DualFamilyTribunalResult<TAnswer> {
    if (!this.outputContractGuard || typeof result.finalAnswer !== "string") {
      return result;
    }
    const spec = extractOutputContract(task.prompt);
    if (!spec.required) {
      return result;
    }
    const validation = validateOutputContract(result.finalAnswer, spec);
    const repaired =
      !validation.ok && validation.normalizedSuggestion !== undefined
        ? (validation.normalizedSuggestion as unknown as TAnswer)
        : result.finalAnswer;
    return {
      ...result,
      finalAnswer: repaired,
      outputContractValidation: validation,
    };
  }

  private resolveUniqueProvenAnswer(
    candidates: readonly SolverCandidateResult<TAnswer>[],
  ): TAnswer | null {
    if (!this.evidenceGate) return null;
    const proven: TAnswer[] = [];
    for (const cand of candidates) {
      if (this.isValidAnswer(cand) && cand.evidence?.tier === "PROVEN_100") {
        proven.push(cand.answer);
      }
    }
    if (proven.length === 0) return null;
    const first = proven[0]!;
    if (proven.every((ans) => this.answersEqual(first, ans))) {
      return first;
    }
    return null;
  }

  private isValidAnswer(
    res: SolverCandidateResult<TAnswer>,
  ): res is SolverCandidateResult<TAnswer> & {
    readonly answer: TAnswer;
  } {
    return res.answer !== null && !res.refused && !this.isAbstentionAnswer(res.answer);
  }

  async solve(task: TribunalTaskInput): Promise<DualFamilyTribunalResult<TAnswer>> {
    const startedAt = Date.now();
    const [leadA, leadB, leadC] = await Promise.all([
      runSolverSafely(this.leadA, task),
      runSolverSafely(this.leadB, task),
      this.leadC ? runSolverSafely(this.leadC, task) : Promise.resolve(undefined),
    ]);

    const allLeads: Array<{
      readonly id: "lead_a" | "lead_b" | "lead_c";
      readonly result: SolverCandidateResult<TAnswer>;
    }> = [
      { id: "lead_a", result: leadA },
      { id: "lead_b", result: leadB },
    ];
    if (leadC !== undefined) {
      allLeads.push({ id: "lead_c", result: leadC });
    }

    const validLeads = allLeads.filter(
      (
        entry,
      ): entry is {
        readonly id: "lead_a" | "lead_b" | "lead_c";
        readonly result: SolverCandidateResult<TAnswer> & { readonly answer: TAnswer };
      } => this.isValidAnswer(entry.result),
    );

    const abstentionLeads = allLeads.filter(
      (entry) => entry.result.answer !== null && this.isAbstentionAnswer(entry.result.answer),
    );
    const abstentionBlockedConsensus = abstentionLeads.length >= 2 && validLeads.length === 0;

    // 0. Primary-Source Evidence Gate: a unique PROVEN_100 proof cannot be overturned by
    //    ungrounded or secondary majority votes.
    const provenLeadAnswer = this.resolveUniqueProvenAnswer(allLeads.map((e) => e.result));
    if (provenLeadAnswer !== null && this.blindVerifyMode !== "always") {
      return this.finalizeOutput(task, {
        finalAnswer: provenLeadAnswer,
        route: "evidence_gate",
        leadA,
        leadB,
        leadC,
        rescuedRefusalFrom: null,
        abstentionBlockedConsensus: false,
        tribunalFallbackUsed: false,
        servedModels: collectServedModels(leadA, leadB, leadC),
        elapsedMs: Date.now() - startedAt,
      });
    }

    // 1. Fast-path consensus when 2+ valid (non-abstention, non-refusal) model families agree.
    let consensusAnswer: TAnswer | null = null;
    for (let i = 0; i < validLeads.length; i += 1) {
      const first = validLeads[i];
      if (first === undefined) continue;
      let matches = 1;
      for (let j = i + 1; j < validLeads.length; j += 1) {
        const candidate = validLeads[j];
        if (
          candidate !== undefined &&
          this.answersEqual(first.result.answer, candidate.result.answer)
        ) {
          matches += 1;
        }
      }
      if (matches >= 2) {
        consensusAnswer = first.result.answer;
        break;
      }
    }

    if (consensusAnswer !== null && this.blindVerifyMode !== "always") {
      return this.finalizeOutput(task, {
        finalAnswer: consensusAnswer,
        route: "consensus",
        leadA,
        leadB,
        leadC,
        rescuedRefusalFrom: null,
        abstentionBlockedConsensus: false,
        tribunalFallbackUsed: false,
        servedModels: collectServedModels(leadA, leadB, leadC),
        elapsedMs: Date.now() - startedAt,
      });
    }

    // 1b. Zero-Anchor Blind Verifier: re-solves raw task input with zero candidate leakage.
    let blindCandidate: SolverCandidateResult<TAnswer> | undefined;
    if (
      this.blindVerifier !== undefined &&
      (this.blindVerifyMode === "always" ||
        (this.blindVerifyMode === "on_disagreement" && consensusAnswer === null))
    ) {
      blindCandidate = await runSolverSafely(this.blindVerifier, task);
      const provenWithBlind = this.resolveUniqueProvenAnswer([
        ...allLeads.map((e) => e.result),
        blindCandidate,
      ]);
      if (provenWithBlind !== null) {
        return this.finalizeOutput(task, {
          finalAnswer: provenWithBlind,
          route: "evidence_gate",
          leadA,
          leadB,
          leadC,
          blindCandidate,
          rescuedRefusalFrom: null,
          abstentionBlockedConsensus: false,
          tribunalFallbackUsed: false,
          servedModels: collectServedModels(leadA, leadB, leadC, blindCandidate),
          elapsedMs: Date.now() - startedAt,
        });
      }
      if (this.isValidAnswer(blindCandidate)) {
        if (consensusAnswer !== null && this.answersEqual(consensusAnswer, blindCandidate.answer)) {
          return this.finalizeOutput(task, {
            finalAnswer: consensusAnswer,
            route: "blind_verified",
            leadA,
            leadB,
            leadC,
            blindCandidate,
            rescuedRefusalFrom: null,
            abstentionBlockedConsensus: false,
            tribunalFallbackUsed: false,
            servedModels: collectServedModels(leadA, leadB, leadC, blindCandidate),
            elapsedMs: Date.now() - startedAt,
          });
        }
        const matchedLead = validLeads.find((entry) =>
          this.answersEqual(entry.result.answer, blindCandidate!.answer!),
        );
        if (matchedLead !== undefined) {
          return this.finalizeOutput(task, {
            finalAnswer: blindCandidate.answer,
            route: "blind_verified",
            leadA,
            leadB,
            leadC,
            blindCandidate,
            rescuedRefusalFrom: null,
            abstentionBlockedConsensus: false,
            tribunalFallbackUsed: false,
            servedModels: collectServedModels(leadA, leadB, leadC, blindCandidate),
            elapsedMs: Date.now() - startedAt,
          });
        }
      }
    }

    // 2. Automatic cross-family refusal fallback when exactly one valid lead survived a refusal.
    const refusedLead = allLeads.find((entry) => entry.result.refused);
    const singleSurvivor = validLeads.length === 1 ? validLeads[0] : undefined;
    if (refusedLead !== undefined && singleSurvivor !== undefined) {
      const survivor = singleSurvivor;
      return this.finalizeOutput(task, {
        finalAnswer: survivor.result.answer,
        route: `${survivor.id}_fallback` as TribunalRoute,
        leadA,
        leadB,
        leadC,
        ...(blindCandidate !== undefined ? { blindCandidate } : {}),
        rescuedRefusalFrom: refusedLead.id,
        abstentionBlockedConsensus: false,
        tribunalFallbackUsed: false,
        servedModels: collectServedModels(leadA, leadB, leadC, blindCandidate),
        elapsedMs: Date.now() - startedAt,
      });
    }

    // 3. Optional single-lead non-refusal error fallback.
    if (!this.invokeTribunalOnSingleLeadError && validLeads.length === 1) {
      const erroredLead = allLeads.find(
        (entry) => entry.result.answer === null && entry.result.error,
      );
      if (erroredLead !== undefined && abstentionLeads.length === 0) {
        const survivor = validLeads[0]!;
        return this.finalizeOutput(task, {
          finalAnswer: survivor.result.answer,
          route: `${survivor.id}_fallback` as TribunalRoute,
          leadA,
          leadB,
          leadC,
          ...(blindCandidate !== undefined ? { blindCandidate } : {}),
          rescuedRefusalFrom: null,
          abstentionBlockedConsensus: false,
          tribunalFallbackUsed: false,
          servedModels: collectServedModels(leadA, leadB, leadC, blindCandidate),
          elapsedMs: Date.now() - startedAt,
        });
      }
    }

    // 4. Fresh-context Adversarial Falsifier Tribunal on disagreement, abstention, or double-empty.
    const adjudicationInput: TribunalAdjudicationInput<TAnswer> = {
      task,
      leadA,
      leadB,
      leadC,
      tribunalSystemPrompt: this.tribunalSystemPrompt,
      tribunalUserPrompt: buildTribunalUserPrompt(
        task.prompt,
        leadA,
        leadB,
        this.maxDerivationChars,
        leadC,
      ),
    };

    let tribunal = await runAdjudicatorSafely(this.primaryTribunal, adjudicationInput);
    let tribunalFallbackUsed = false;

    if (
      (tribunal.refused || (tribunal.answer === null && tribunal.error)) &&
      this.fallbackTribunal
    ) {
      tribunal = await runAdjudicatorSafely(this.fallbackTribunal, adjudicationInput);
      tribunalFallbackUsed = true;
    }

    const validTribunalAnswer =
      tribunal.answer !== null && !this.isAbstentionAnswer(tribunal.answer)
        ? tribunal.answer
        : null;
    const finalAnswer =
      validTribunalAnswer ??
      validLeads[0]?.result.answer ??
      tribunal.answer ??
      leadA.answer ??
      leadB.answer ??
      leadC?.answer ??
      null;
    const route: TribunalRoute =
      finalAnswer === null ? "unresolved" : tribunalFallbackUsed ? "tribunal_fallback" : "tribunal";

    return this.finalizeOutput(task, {
      finalAnswer,
      route,
      leadA,
      leadB,
      leadC,
      ...(blindCandidate !== undefined ? { blindCandidate } : {}),
      tribunal,
      rescuedRefusalFrom: null,
      abstentionBlockedConsensus,
      tribunalFallbackUsed,
      servedModels: collectServedModels(leadA, leadB, leadC, blindCandidate, tribunal),
      elapsedMs: Date.now() - startedAt,
    });
  }
}

/** Creates a DualFamilyTribunalOrchestrator instance. */
export function createDualFamilyTribunalOrchestrator<TAnswer>(
  options: DualFamilyTribunalOptions<TAnswer>,
): DualFamilyTribunalOrchestrator<TAnswer> {
  return new DualFamilyTribunalOrchestrator<TAnswer>(options);
}
