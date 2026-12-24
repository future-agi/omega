/**
 * Dual-family parallel consensus orchestrator with automatic cross-family
 * provider-refusal fallback and fresh-context adversarial falsifier tribunal.
 */

/** Routing path taken by DualFamilyTribunalOrchestrator to produce a final answer. */
export type TribunalRoute =
  | "consensus"
  | "lead_a_fallback"
  | "lead_b_fallback"
  | "tribunal"
  | "tribunal_fallback"
  | "unresolved";

/** Candidate answer and provenance returned by an individual solver or adjudicator. */
export interface SolverCandidateResult<TAnswer> {
  readonly answer: TAnswer | null;
  readonly rawText: string;
  readonly servedModel?: string;
  readonly refused?: boolean;
  readonly error?: string;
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
  /** Primary fresh-context adversarial falsifier adjudicator (invoked on disagreement). */
  readonly primaryTribunal: TribunalAdjudicatorFn<TAnswer>;
  /** Alternate model-family adjudicator used automatically if primaryTribunal hits a provider refusal. */
  readonly fallbackTribunal?: TribunalAdjudicatorFn<TAnswer>;
  /** Equality predicate for consensus detection (default: strict Object.is / trimmed case-insensitive strings). */
  readonly answersEqual?: (a: TAnswer, b: TAnswer) => boolean;
  /** Optional custom tribunal system prompt. */
  readonly tribunalSystemPrompt?: string;
  /** Maximum character tail kept from each solver derivation when building the tribunal prompt (default: 3500). */
  readonly maxDerivationChars?: number;
  /**
   * When true, a non-refusal single-lead error still invokes the tribunal to verify the
   * surviving lead's answer. When false (default), falls back to the surviving lead.
   */
  readonly invokeTribunalOnSingleLeadError?: boolean;
}

/** Structured result and provenance returned by DualFamilyTribunalOrchestrator. */
export interface DualFamilyTribunalResult<TAnswer> {
  readonly finalAnswer: TAnswer | null;
  readonly route: TribunalRoute;
  readonly leadA: SolverCandidateResult<TAnswer>;
  readonly leadB: SolverCandidateResult<TAnswer>;
  readonly tribunal?: SolverCandidateResult<TAnswer>;
  readonly rescuedRefusalFrom: "lead_a" | "lead_b" | null;
  readonly tribunalFallbackUsed: boolean;
  readonly servedModels: readonly string[];
  readonly elapsedMs: number;
}

/** System prompt for the fresh-context adversarial falsifier tribunal. */
export const OMEGA_ADVERSARIAL_TRIBUNAL_SYSTEM_PROMPT =
  "You are a fresh-context Adversarial Falsifier Tribunal adjudicating a disagreement between two independent solvers. " +
  "Do NOT defer to either solver by authority. Actively try to FALSIFY BOTH derivations by checking every assumption, " +
  "sign, boundary condition, unit, theorem, and edge case independently, then state the verified final answer.";

const PROVIDER_REFUSAL_RE =
  /\b(?:refusal|content[_\s-]?filter|safety[_\s-]?policy|policy[_\s-]?violation|content\s+policy|blocked\s+by\s+safety|cannot\s+assist\s+with\s+that|safety\s+classifier|moderation[_\s-]?blocked)\b/i;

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

function defaultAnswersEqual<TAnswer>(a: TAnswer, b: TAnswer): boolean {
  if (typeof a === "string" && typeof b === "string") {
    return a.trim().toLowerCase() === b.trim().toLowerCase();
  }
  return Object.is(a, b);
}

/** Builds the adjudication prompt comparing both candidate solver derivations. */
export function buildTribunalUserPrompt<TAnswer>(
  taskPrompt: string,
  leadA: SolverCandidateResult<TAnswer>,
  leadB: SolverCandidateResult<TAnswer>,
  maxDerivationChars = 3500,
): string {
  const tailA = (leadA.rawText || "").slice(-maxDerivationChars);
  const tailB = (leadB.rawText || "").slice(-maxDerivationChars);
  return (
    `=== PROBLEM ===\n${taskPrompt}\n\n` +
    `=== SOLVER A (answer: ${String(leadA.answer)}) ===\n${tailA}\n\n` +
    `=== SOLVER B (answer: ${String(leadB.answer)}) ===\n${tailB}\n\n` +
    "Independently verify and falsify both solutions, identify the exact error in any wrong derivation, and state the verified final answer."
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

/** Runs two independent model-family solvers in parallel with consensus fast-path, cross-family refusal fallback, and fresh-context adversarial adjudication. */
export class DualFamilyTribunalOrchestrator<TAnswer> {
  private readonly leadA: TribunalSolverFn<TAnswer>;
  private readonly leadB: TribunalSolverFn<TAnswer>;
  private readonly primaryTribunal: TribunalAdjudicatorFn<TAnswer>;
  private readonly fallbackTribunal: TribunalAdjudicatorFn<TAnswer> | undefined;
  private readonly answersEqual: (a: TAnswer, b: TAnswer) => boolean;
  private readonly tribunalSystemPrompt: string;
  private readonly maxDerivationChars: number;
  private readonly invokeTribunalOnSingleLeadError: boolean;

  constructor(options: DualFamilyTribunalOptions<TAnswer>) {
    this.leadA = options.leadA;
    this.leadB = options.leadB;
    this.primaryTribunal = options.primaryTribunal;
    this.fallbackTribunal = options.fallbackTribunal;
    this.answersEqual = options.answersEqual ?? defaultAnswersEqual;
    this.tribunalSystemPrompt =
      options.tribunalSystemPrompt ?? OMEGA_ADVERSARIAL_TRIBUNAL_SYSTEM_PROMPT;
    this.maxDerivationChars = options.maxDerivationChars ?? 3500;
    this.invokeTribunalOnSingleLeadError = options.invokeTribunalOnSingleLeadError ?? false;
  }

  async solve(task: TribunalTaskInput): Promise<DualFamilyTribunalResult<TAnswer>> {
    const startedAt = Date.now();
    const [leadA, leadB] = await Promise.all([
      runSolverSafely(this.leadA, task),
      runSolverSafely(this.leadB, task),
    ]);

    // 1. Fast-path consensus when both model families agree.
    if (
      leadA.answer !== null &&
      leadB.answer !== null &&
      this.answersEqual(leadA.answer, leadB.answer)
    ) {
      return {
        finalAnswer: leadA.answer,
        route: "consensus",
        leadA,
        leadB,
        rescuedRefusalFrom: null,
        tribunalFallbackUsed: false,
        servedModels: collectServedModels(leadA, leadB),
        elapsedMs: Date.now() - startedAt,
      };
    }

    // 2. Automatic cross-family refusal fallback.
    if (leadA.answer === null && leadB.answer !== null && leadA.refused) {
      return {
        finalAnswer: leadB.answer,
        route: "lead_b_fallback",
        leadA,
        leadB,
        rescuedRefusalFrom: "lead_a",
        tribunalFallbackUsed: false,
        servedModels: collectServedModels(leadA, leadB),
        elapsedMs: Date.now() - startedAt,
      };
    }

    if (leadB.answer === null && leadA.answer !== null && leadB.refused) {
      return {
        finalAnswer: leadA.answer,
        route: "lead_a_fallback",
        leadA,
        leadB,
        rescuedRefusalFrom: "lead_b",
        tribunalFallbackUsed: false,
        servedModels: collectServedModels(leadA, leadB),
        elapsedMs: Date.now() - startedAt,
      };
    }

    // 3. Optional single-lead non-refusal error fallback.
    if (!this.invokeTribunalOnSingleLeadError) {
      if (leadA.answer === null && leadA.error && leadB.answer !== null) {
        return {
          finalAnswer: leadB.answer,
          route: "lead_b_fallback",
          leadA,
          leadB,
          rescuedRefusalFrom: null,
          tribunalFallbackUsed: false,
          servedModels: collectServedModels(leadA, leadB),
          elapsedMs: Date.now() - startedAt,
        };
      }
      if (leadB.answer === null && leadB.error && leadA.answer !== null) {
        return {
          finalAnswer: leadA.answer,
          route: "lead_a_fallback",
          leadA,
          leadB,
          rescuedRefusalFrom: null,
          tribunalFallbackUsed: false,
          servedModels: collectServedModels(leadA, leadB),
          elapsedMs: Date.now() - startedAt,
        };
      }
    }

    // 4. Fresh-context Adversarial Falsifier Tribunal on disagreement or double-empty.
    const adjudicationInput: TribunalAdjudicationInput<TAnswer> = {
      task,
      leadA,
      leadB,
      tribunalSystemPrompt: this.tribunalSystemPrompt,
      tribunalUserPrompt: buildTribunalUserPrompt(
        task.prompt,
        leadA,
        leadB,
        this.maxDerivationChars,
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

    const finalAnswer = tribunal.answer ?? leadA.answer ?? leadB.answer ?? null;
    const route: TribunalRoute =
      finalAnswer === null ? "unresolved" : tribunalFallbackUsed ? "tribunal_fallback" : "tribunal";

    return {
      finalAnswer,
      route,
      leadA,
      leadB,
      tribunal,
      rescuedRefusalFrom: null,
      tribunalFallbackUsed,
      servedModels: collectServedModels(leadA, leadB, tribunal),
      elapsedMs: Date.now() - startedAt,
    };
  }
}

/** Creates a DualFamilyTribunalOrchestrator instance. */
export function createDualFamilyTribunalOrchestrator<TAnswer>(
  options: DualFamilyTribunalOptions<TAnswer>,
): DualFamilyTribunalOrchestrator<TAnswer> {
  return new DualFamilyTribunalOrchestrator<TAnswer>(options);
}
