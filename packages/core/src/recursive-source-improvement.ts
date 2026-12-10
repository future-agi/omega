import { createHash } from "node:crypto";

export interface SourceCodegenPort {
  improve(
    currentSource: string,
    goal: string,
    priorFailures: readonly SourceImprovementFailure[]
  ): Promise<{ source: string }>;
}

export interface SourceEvaluationPort {
  evaluate(source: string): Promise<{ passes: boolean; fitness: number }>;
}

export interface SourceArtifactPort {
  readSource(): string | Promise<string>;
  writeSource(source: string): void | Promise<void>;
}

export interface SourceImprovementFailure {
  readonly phase: "codegen" | "evaluation" | "fitness_gate";
  readonly reason: string;
  readonly sourceHash?: string;
  readonly fitnessBefore?: number;
  readonly fitnessAfter?: number;
}

export interface AgentConsciousness {
  readonly memory: readonly unknown[];
  readonly learnings: readonly unknown[];
  readonly identity: Readonly<Record<string, unknown>>;
  readonly generation: number;
}

export interface ImproveOwnSourceInput {
  readonly artifact: SourceArtifactPort;
  readonly goal: string;
  readonly codegen: SourceCodegenPort;
  readonly evaluator: SourceEvaluationPort;
  readonly consciousness: AgentConsciousness;
  readonly priorFailures?: readonly SourceImprovementFailure[];
  /**
   * The already-known evaluation of the current (prior) source. When provided, the prior source is NOT
   * re-evaluated — the caller has already measured it. This matters when `evaluate` is expensive (e.g. a
   * multi-minute Terminal-Bench run): the recursive driver knows each generation's fitness from the prior
   * iteration, so re-measuring the unchanged prior source is pure wasted spend. Omit it to evaluate fresh.
   */
  readonly priorEvaluation?: { readonly passes: boolean; readonly fitness: number };
}

export interface ImproveOwnSourceResult {
  readonly adopted: boolean;
  readonly newSource: string;
  readonly fitnessBefore: number;
  readonly fitnessAfter: number;
  readonly candidateFitness: number;
  readonly candidatePassed: boolean;
  readonly sourceHashBefore: string;
  readonly sourceHashAfter: string;
  readonly candidateSourceHash: string;
  readonly consciousness: AgentConsciousness;
  rollback(): Promise<void>;
}

export interface RecursiveSelfImproveOptions {
  /** Number of candidate generations to attempt after the current generation. */
  readonly maxGenerations: number;
  /** Candidate-attempt budget. One codegen + sandbox evaluation consumes one unit. */
  readonly budget: number;
  /**
   * When the initial source ALREADY passes, return immediately without attempting any generation.
   * Opt-in (default false) because continuous-fitness callers legitimately keep improving a passing
   * source; binary pass/fail callers (e.g. a Terminal-Bench task that already scores 1.0) set this to
   * avoid burning a codegen + evaluation that can never adopt.
   */
  readonly stopWhenInitialPasses?: boolean;
  /**
   * Minimum required fitness improvement over the prior best for a passing candidate to be adopted.
   * Defaults to 0, preserving the existing strictly-greater-than adoption gate.
   */
  readonly minFitnessDelta?: number;
}

export interface RecursiveSourceLineageEntry {
  readonly generation: number;
  readonly fitness: number;
  readonly sourceHash: string;
}

export interface RecursiveSelfImproveResult {
  readonly lineage: readonly RecursiveSourceLineageEntry[];
  readonly finalSource: string;
  readonly finalFitness: number;
  readonly finalConsciousness: AgentConsciousness;
  readonly stoppedReason: "no_improvement" | "budget_exhausted" | "max_generations" | "already_passing";
  readonly budgetRemaining: number;
  rollback(): Promise<void>;
}

export function hashSource(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

export async function improveOwnSource(input: ImproveOwnSourceInput): Promise<ImproveOwnSourceResult> {
  const priorSource = await input.artifact.readSource();
  // Reuse the caller's known evaluation when supplied (avoids re-running an expensive evaluator on the
  // unchanged prior source); otherwise measure it fresh.
  const priorEvaluation = input.priorEvaluation ?? await input.evaluator.evaluate(priorSource);
  assertNumericFitness("current source", priorEvaluation.fitness);

  const candidate = await input.codegen.improve(
    priorSource,
    input.goal,
    input.priorFailures ?? []
  );
  const candidateEvaluation = await input.evaluator.evaluate(candidate.source);
  assertNumericFitness("candidate source", candidateEvaluation.fitness);

  const sourceHashBefore = hashSource(priorSource);
  const candidateSourceHash = hashSource(candidate.source);
  const mayAdopt =
    candidateEvaluation.passes &&
    candidateEvaluation.fitness > priorEvaluation.fitness;

  if (!mayAdopt) {
    return {
      adopted: false,
      newSource: priorSource,
      fitnessBefore: priorEvaluation.fitness,
      fitnessAfter: priorEvaluation.fitness,
      candidateFitness: candidateEvaluation.fitness,
      candidatePassed: candidateEvaluation.passes,
      sourceHashBefore,
      sourceHashAfter: sourceHashBefore,
      candidateSourceHash,
      consciousness: input.consciousness,
      rollback: async () => {
        await input.artifact.writeSource(priorSource);
      }
    };
  }

  await input.artifact.writeSource(candidate.source);
  const transferredConsciousness = transferConsciousness(input.consciousness);

  return {
    adopted: true,
    newSource: candidate.source,
    fitnessBefore: priorEvaluation.fitness,
    fitnessAfter: candidateEvaluation.fitness,
    candidateFitness: candidateEvaluation.fitness,
    candidatePassed: candidateEvaluation.passes,
    sourceHashBefore,
    sourceHashAfter: candidateSourceHash,
    candidateSourceHash,
    consciousness: transferredConsciousness,
    rollback: async () => {
      await input.artifact.writeSource(priorSource);
    }
  };
}

export async function recursivelySelfImprove(
  input: ImproveOwnSourceInput,
  options: RecursiveSelfImproveOptions
): Promise<RecursiveSelfImproveResult> {
  const maxGenerations = nonNegativeInteger("maxGenerations", options.maxGenerations);
  const budget = nonNegativeInteger("budget", options.budget);
  const minFitnessDelta = nonNegativeNumber("minFitnessDelta", options.minFitnessDelta ?? 0);
  const allowedAttempts = Math.min(maxGenerations, budget);
  const initialSource = await input.artifact.readSource();
  // Reuse a caller-supplied evaluation of the initial source (it is the current/prior source) instead of
  // re-measuring it — the same expensive-evaluator guard applied to the recursive loop below.
  const initialEvaluation = input.priorEvaluation ?? await input.evaluator.evaluate(initialSource);
  assertNumericFitness("current source", initialEvaluation.fitness);

  const lineage: RecursiveSourceLineageEntry[] = [
    {
      generation: input.consciousness.generation,
      fitness: initialEvaluation.fitness,
      sourceHash: hashSource(initialSource)
    }
  ];

  // Binary pass/fail callers: a source that already passes cannot be improved by the `passes && fitness >
  // prior` adoption gate (no candidate can exceed a maxed score), so attempting a generation just wastes a
  // codegen + evaluation. Stop now when opted in.
  if (options.stopWhenInitialPasses === true && initialEvaluation.passes) {
    return {
      lineage,
      finalSource: initialSource,
      finalFitness: initialEvaluation.fitness,
      finalConsciousness: input.consciousness,
      stoppedReason: "already_passing",
      budgetRemaining: budget,
      rollback: async () => {
        await input.artifact.writeSource(initialSource);
      }
    };
  }
  let consciousness = input.consciousness;
  let finalSource = initialSource;
  let finalFitness = initialEvaluation.fitness;
  // Carry the known evaluation of the current source so each generation doesn't re-measure it (the prior
  // source is unchanged until a candidate is adopted, and its fitness is already known here).
  let priorEvaluation: { passes: boolean; fitness: number } = initialEvaluation;
  let attemptsUsed = 0;
  let stoppedReason: RecursiveSelfImproveResult["stoppedReason"] =
    allowedAttempts === 0
      ? budget === 0
        ? "budget_exhausted"
        : "max_generations"
      : "no_improvement";

  for (let attempt = 0; attempt < allowedAttempts; attempt += 1) {
    attemptsUsed += 1;
    const result = await improveOwnSource({
      ...input,
      consciousness,
      priorEvaluation,
      priorFailures: input.priorFailures ?? []
    });

    if (!result.adopted) {
      stoppedReason = "no_improvement";
      break;
    }

    if (minFitnessDelta > 0 && result.fitnessAfter - result.fitnessBefore < minFitnessDelta) {
      await result.rollback();
      stoppedReason = "no_improvement";
      break;
    }

    consciousness = result.consciousness;
    finalSource = result.newSource;
    finalFitness = result.fitnessAfter;
    // The adopted candidate is the next iteration's prior source; its fitness is already measured.
    priorEvaluation = { passes: result.candidatePassed, fitness: result.candidateFitness };
    lineage.push({
      generation: consciousness.generation,
      fitness: finalFitness,
      sourceHash: result.sourceHashAfter
    });

    if (attempt === allowedAttempts - 1) {
      stoppedReason = budget <= maxGenerations ? "budget_exhausted" : "max_generations";
    }
  }

  return {
    lineage,
    finalSource,
    finalFitness,
    finalConsciousness: consciousness,
    stoppedReason,
    budgetRemaining: Math.max(0, budget - attemptsUsed),
    rollback: async () => {
      await input.artifact.writeSource(initialSource);
    }
  };
}

function transferConsciousness(consciousness: AgentConsciousness): AgentConsciousness {
  return {
    ...consciousness,
    generation: consciousness.generation + 1
  };
}

function assertNumericFitness(label: string, fitness: number): void {
  if (Number.isNaN(fitness)) {
    throw new Error(`${label} fitness must be a comparable number`);
  }
}

function nonNegativeInteger(label: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

function nonNegativeNumber(label: string, value: number): number {
  if (Number.isNaN(value) || value < 0) {
    throw new Error(`${label} must be a non-negative number`);
  }
  return value;
}
