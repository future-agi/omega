import { randomUUID } from "node:crypto";
import type { SwarmAcceptanceDecision, SwarmAcceptanceInput } from "../types.js";
import { decideSwarmAcceptance } from "../verifier.js";
import { ownField, sha256Hex } from "./own-fields.js";

/**
 * Breakthrough #1: Speculative Shadow-Fork Racing & Patch Fusion (SpeculativeArena).
 *
 * Uses an Expected Value of Competition (EVC) gate to decide when a hard task warrants
 * racing 2-3 heterogeneous model/strategy runners in isolated worktrees. Independently
 * blind-verifies candidates (enforcing writer !== verifier and runnerId !== verifier),
 * early-kills losing runners with a bounded grace window so unresponsive losers never hang
 * `race()`, supports external AbortSignals, and re-verifies any fused patch before adoption.
 */

export interface EvcGateInput {
  /** Estimated failure probability for a single runner in [0, 1]. */
  readonly singleRunnerFailureProbability: number;
  /** Expected downstream retry / delay / CI-churn cost if the single runner fails. */
  readonly failurePenaltyMicroUsd: bigint;
  /** Marginal cost of each additional speculative branch. */
  readonly marginalBranchCostMicroUsd: bigint;
  /** Maximum candidate branches allowed (typically 2 or 3). */
  readonly maxBranches?: number;
  /** Force racing even when EVC is negative (e.g., critical security patch). */
  readonly forceRace?: boolean;
}

export interface EvcGateDecision {
  readonly shouldRace: boolean;
  readonly recommendedBranches: number;
  readonly expectedValueMicroUsd: bigint;
  readonly reason: string;
}

export interface SpeculativeRunnerSpec {
  readonly runnerId: string;
  readonly model: string;
  readonly strategy: string;
  readonly worktreeBranch: string;
  readonly execute: (context: {
    readonly raceId: string;
    readonly runnerId: string;
    readonly signal: AbortSignal;
  }) => Promise<SpeculativeCandidateOutput>;
}

export interface SpeculativePatchFile {
  readonly path: string;
  readonly content: string;
  readonly diffLines: number;
  readonly kind: "production" | "test";
}

export interface SpeculativeCandidateOutput {
  readonly authorId: string;
  readonly summary: string;
  readonly files: readonly SpeculativePatchFile[];
  readonly tokensUsed: number;
  readonly costMicroUsd: bigint;
  readonly durationMs: number;
  /** Optional estimate of full-run token budget for early-kill savings accounting. */
  readonly estimatedFullRunTokens?: number;
  readonly estimatedFullRunCostMicroUsd?: bigint;
}

export interface BlindCandidateVerdict extends SwarmAcceptanceInput {
  readonly verifierId: string;
  /** Composite quality score in [0, 100]. */
  readonly score: number;
  /** Newly covered branches/assertions contributed by candidate tests. */
  readonly testCoverageDelta: number;
  readonly notes: string;
}

export type BlindCandidateVerifier = (
  candidate: SpeculativeCandidateOutput,
  spec: SpeculativeRunnerSpec,
) => Promise<BlindCandidateVerdict>;

export interface EvaluatedCandidate {
  readonly runnerId: string;
  readonly model: string;
  readonly strategy: string;
  readonly worktreeBranch: string;
  readonly abortedEarly: boolean;
  readonly orphaned?: boolean;
  readonly output?: SpeculativeCandidateOutput;
  readonly verdict?: BlindCandidateVerdict;
  readonly acceptance?: SwarmAcceptanceDecision;
  readonly error?: string;
}

export interface FusedPatchBundle {
  readonly productionSourceRunnerId: string;
  readonly testSourceRunnerId: string;
  readonly files: readonly SpeculativePatchFile[];
  readonly totalDiffLines: number;
  readonly combinedCoverageDelta: number;
  readonly bundleDigest: string;
}

export interface SpeculativeRaceResult {
  readonly raceId: string;
  readonly mode: "winner" | "fused" | "exhausted";
  readonly evcDecision: EvcGateDecision;
  readonly winnerRunnerId?: string;
  readonly fusedBundle?: FusedPatchBundle;
  readonly candidates: readonly EvaluatedCandidate[];
  readonly earlyKilledRunnerIds: readonly string[];
  readonly tokensSavedByEarlyKill: number;
  readonly costSavedMicroUsd: bigint;
  readonly totalSpentMicroUsd: bigint;
}

export interface SpeculativeArenaOptions {
  /** Minimum score on a decisive verified pass that triggers immediate early-kill of losers. */
  readonly earlyKillScoreThreshold?: number;
  /** Bounded grace period (ms) to let aborted losers settle before resolving `race()`. */
  readonly earlyKillGraceMs?: number;
  /** Whether to fuse cleanest minimal production diff + strongest non-overlapping tests. */
  readonly enablePatchFusion?: boolean;
}

export interface SpeculativeRaceCallOptions {
  readonly signal?: AbortSignal;
}

/**
 * Evaluate whether speculative shadow-fork racing has positive Expected Value of Competition.
 * Independent failure probability of k branches is p^k; reduction in failure probability is p - p^k.
 */
export function evaluateEvcGate(input: EvcGateInput): EvcGateDecision {
  const pFail = Math.min(1, Math.max(0, input.singleRunnerFailureProbability));
  const maxBranches = Math.max(1, Math.min(4, ownField(input, "maxBranches") ?? 3));
  const forceRace = Boolean(ownField(input, "forceRace"));

  if (maxBranches <= 1) {
    return {
      shouldRace: false,
      recommendedBranches: 1,
      expectedValueMicroUsd: 0n,
      reason: "maxBranches is 1",
    };
  }

  let bestK = 1;
  let bestEvc = 0n;

  for (let k = 2; k <= maxBranches; k += 1) {
    const failureReduction = pFail - pFail ** k;
    const reductionBps = BigInt(Math.round(failureReduction * 10_000));
    const expectedBenefit = (input.failurePenaltyMicroUsd * reductionBps) / 10_000n;
    const extraCost = input.marginalBranchCostMicroUsd * BigInt(k - 1);
    const netEvc = expectedBenefit - extraCost;
    if (netEvc > bestEvc) {
      bestEvc = netEvc;
      bestK = k;
    }
  }

  if (bestK > 1) {
    return {
      shouldRace: true,
      recommendedBranches: bestK,
      expectedValueMicroUsd: bestEvc,
      reason: `positive EVC (+${bestEvc.toString()} micro-USD) at ${bestK} parallel branches`,
    };
  }

  if (forceRace) {
    const fallbackBranches = Math.min(2, maxBranches);
    return {
      shouldRace: true,
      recommendedBranches: fallbackBranches,
      expectedValueMicroUsd: bestEvc,
      reason: `forced speculative race (${fallbackBranches} branches)`,
    };
  }

  return {
    shouldRace: false,
    recommendedBranches: 1,
    expectedValueMicroUsd: 0n,
    reason: "single runner is optimal; EVC does not justify extra branches",
  };
}

/**
 * Attempt to fuse the cleanest minimal production patch (requiring >= 1 production file) from
 * one verified candidate with higher-coverage, non-overlapping test files from another.
 */
export function fuseVerifiedCandidates(
  passing: readonly EvaluatedCandidate[],
): FusedPatchBundle | undefined {
  if (passing.length < 2) {
    return undefined;
  }

  const withMetrics = passing
    .filter(
      (
        c,
      ): c is EvaluatedCandidate & {
        readonly output: SpeculativeCandidateOutput;
        readonly verdict: BlindCandidateVerdict;
      } => c.output !== undefined && c.verdict !== undefined,
    )
    .map((candidate) => {
      const prodFiles = candidate.output.files.filter((file) => file.kind === "production");
      const testFiles = candidate.output.files.filter((file) => file.kind === "test");
      const prodDiffLines = prodFiles.reduce((acc, file) => acc + file.diffLines, 0);
      return { candidate, prodFiles, testFiles, prodDiffLines };
    });

  if (withMetrics.length < 2) {
    return undefined;
  }

  // Require at least one production file so an empty-prod candidate never wins as "cleanest".
  const prodCandidates = withMetrics.filter((entry) => entry.prodFiles.length > 0);
  if (prodCandidates.length === 0) {
    return undefined;
  }

  const byCleanProd = [...prodCandidates].sort(
    (a, b) =>
      a.prodDiffLines - b.prodDiffLines || b.candidate.verdict.score - a.candidate.verdict.score,
  );
  const byBestTests = [...withMetrics].sort(
    (a, b) =>
      b.candidate.verdict.testCoverageDelta - a.candidate.verdict.testCoverageDelta ||
      b.testFiles.length - a.testFiles.length,
  );

  const prodPick = byCleanProd[0];
  const testPick = byBestTests[0];
  if (prodPick === undefined || testPick === undefined) {
    return undefined;
  }
  if (prodPick.candidate.runnerId === testPick.candidate.runnerId) {
    return undefined;
  }
  if (testPick.testFiles.length === 0) {
    return undefined;
  }
  if (
    testPick.candidate.verdict.testCoverageDelta <= prodPick.candidate.verdict.testCoverageDelta
  ) {
    return undefined;
  }

  const prodPaths = new Set(prodPick.prodFiles.map((file) => file.path));
  for (const testFile of testPick.testFiles) {
    if (prodPaths.has(testFile.path)) {
      return undefined;
    }
  }

  const fusedFiles: SpeculativePatchFile[] = [...prodPick.prodFiles, ...testPick.testFiles];
  const fusedPaths = new Set(fusedFiles.map((file) => file.path));
  for (const extraTest of prodPick.testFiles) {
    if (!fusedPaths.has(extraTest.path)) {
      fusedFiles.push(extraTest);
      fusedPaths.add(extraTest.path);
    }
  }

  const totalDiffLines = fusedFiles.reduce((acc, file) => acc + file.diffLines, 0);
  const combinedCoverageDelta = Math.max(
    prodPick.candidate.verdict.testCoverageDelta,
    testPick.candidate.verdict.testCoverageDelta,
  );

  return {
    productionSourceRunnerId: prodPick.candidate.runnerId,
    testSourceRunnerId: testPick.candidate.runnerId,
    files: fusedFiles,
    totalDiffLines,
    combinedCoverageDelta,
    bundleDigest: sha256Hex({
      prod: prodPick.candidate.runnerId,
      tests: testPick.candidate.runnerId,
      files: fusedFiles.map((file) => ({ path: file.path, content: file.content })),
    }),
  };
}

export class SpeculativeArena {
  private readonly earlyKillScoreThreshold: number;
  private readonly earlyKillGraceMs: number;
  private readonly enablePatchFusion: boolean;

  constructor(options?: SpeculativeArenaOptions) {
    this.earlyKillScoreThreshold = ownField(options, "earlyKillScoreThreshold") ?? 92;
    this.earlyKillGraceMs = Math.max(10, Math.floor(ownField(options, "earlyKillGraceMs") ?? 100));
    this.enablePatchFusion = ownField(options, "enablePatchFusion") ?? true;
  }

  /**
   * Race 1..N shadow-fork runners gated by EVC, blind-verify every finished output
   * (enforcing writer !== verifier and runnerId !== verifier), early-kill slower losers on
   * a decisive high-score win without blocking on unresponsive losers, and re-verify any
   * fused patch before returning `mode: "fused"`.
   */
  async race(
    runners: readonly SpeculativeRunnerSpec[],
    verifier: BlindCandidateVerifier,
    evcInput: EvcGateInput,
    callOptions?: SpeculativeRaceCallOptions,
  ): Promise<SpeculativeRaceResult> {
    const seenRunnerIds = new Set<string>();
    for (const runner of runners) {
      if (seenRunnerIds.has(runner.runnerId)) {
        throw new Error(`duplicate runnerId "${runner.runnerId}" in speculative race`);
      }
      seenRunnerIds.add(runner.runnerId);
    }

    const raceId = `race-${randomUUID()}`;
    const evcDecision = evaluateEvcGate({
      ...evcInput,
      maxBranches: Math.min(ownField(evcInput, "maxBranches") ?? runners.length, runners.length),
    });

    if (runners.length === 0) {
      return {
        raceId,
        mode: "exhausted",
        evcDecision,
        candidates: [],
        earlyKilledRunnerIds: [],
        tokensSavedByEarlyKill: 0,
        costSavedMicroUsd: 0n,
        totalSpentMicroUsd: 0n,
      };
    }

    const activeRunners = evcDecision.shouldRace
      ? runners.slice(0, evcDecision.recommendedBranches)
      : runners.slice(0, 1);

    const specById = new Map<string, SpeculativeRunnerSpec>();
    const controllers = new Map<string, AbortController>();
    const settledIds = new Set<string>();
    const earlyKilledIds = new Set<string>();
    const evaluatedById = new Map<string, EvaluatedCandidate>();

    for (const runner of activeRunners) {
      specById.set(runner.runnerId, runner);
      controllers.set(runner.runnerId, new AbortController());
    }

    let resolveEarlyFinish: (() => void) | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const earlyFinishPromise = new Promise<void>((resolvePromise) => {
      resolveEarlyFinish = resolvePromise;
    });

    const triggerGraceDeadline = (): void => {
      if (graceTimer !== undefined) return;
      graceTimer = setTimeout(() => {
        resolveEarlyFinish?.();
      }, this.earlyKillGraceMs);
      if (typeof graceTimer.unref === "function") {
        graceTimer.unref();
      }
    };

    const abortAllRunners = (reason: string): void => {
      for (const [runnerId, controller] of controllers.entries()) {
        if (settledIds.has(runnerId)) continue;
        if (!controller.signal.aborted) {
          earlyKilledIds.add(runnerId);
          controller.abort(reason);
        }
      }
      triggerGraceDeadline();
    };

    const abortOtherRunners = (winnerId: string): void => {
      let abortedAny = false;
      for (const [runnerId, controller] of controllers.entries()) {
        if (runnerId === winnerId || settledIds.has(runnerId)) continue;
        if (!controller.signal.aborted) {
          earlyKilledIds.add(runnerId);
          controller.abort(`early-kill: winner ${winnerId} decisively verified`);
          abortedAny = true;
        }
      }
      if (abortedAny) {
        triggerGraceDeadline();
      }
    };

    const externalSignal = ownField(callOptions, "signal");
    const onExternalAbort = (): void => {
      abortAllRunners("external-signal-aborted");
    };
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const runnerPromises = activeRunners.map(async (runner) => {
      const controller = controllers.get(runner.runnerId);
      if (controller === undefined) return;

      try {
        const output = await runner.execute({
          raceId,
          runnerId: runner.runnerId,
          signal: controller.signal,
        });
        settledIds.add(runner.runnerId);

        if (controller.signal.aborted) {
          evaluatedById.set(runner.runnerId, {
            runnerId: runner.runnerId,
            model: runner.model,
            strategy: runner.strategy,
            worktreeBranch: runner.worktreeBranch,
            abortedEarly: true,
            output,
          });
          return;
        }

        const verdict = await verifier(output, runner);
        // Blind verification invariant: verifier must differ from BOTH authorId and runnerId.
        if (verdict.verifierId === output.authorId || verdict.verifierId === runner.runnerId) {
          evaluatedById.set(runner.runnerId, {
            runnerId: runner.runnerId,
            model: runner.model,
            strategy: runner.strategy,
            worktreeBranch: runner.worktreeBranch,
            abortedEarly: false,
            output,
            verdict,
            acceptance: {
              accept: false,
              kind: "failed",
              reason: "blind-verifier violation: author/runner cannot verify own candidate",
            },
          });
          return;
        }

        const acceptance = decideSwarmAcceptance(verdict);
        evaluatedById.set(runner.runnerId, {
          runnerId: runner.runnerId,
          model: runner.model,
          strategy: runner.strategy,
          worktreeBranch: runner.worktreeBranch,
          abortedEarly: false,
          output,
          verdict,
          acceptance,
        });

        if (
          acceptance.accept &&
          acceptance.kind === "verified" &&
          verdict.score >= this.earlyKillScoreThreshold
        ) {
          abortOtherRunners(runner.runnerId);
        }
      } catch (err) {
        settledIds.add(runner.runnerId);
        evaluatedById.set(runner.runnerId, {
          runnerId: runner.runnerId,
          model: runner.model,
          strategy: runner.strategy,
          worktreeBranch: runner.worktreeBranch,
          abortedEarly: controller.signal.aborted,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    const allSettled = Promise.all(runnerPromises).then(() => undefined);
    // Attach catch handler so orphaned background promises never cause unhandled rejections.
    void allSettled.catch(() => undefined);

    try {
      await Promise.race([allSettled, earlyFinishPromise]);
    } finally {
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
      }
      if (externalSignal !== undefined) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }

    // Record any runner that ignored abort past the grace window as orphaned.
    for (const runner of activeRunners) {
      if (!evaluatedById.has(runner.runnerId)) {
        evaluatedById.set(runner.runnerId, {
          runnerId: runner.runnerId,
          model: runner.model,
          strategy: runner.strategy,
          worktreeBranch: runner.worktreeBranch,
          abortedEarly: true,
          orphaned: true,
          error: "early-kill grace timeout exceeded (runner orphaned)",
        });
      }
    }

    const candidates = activeRunners
      .map((runner) => evaluatedById.get(runner.runnerId))
      .filter((item): item is EvaluatedCandidate => item !== undefined);

    const passing = candidates.filter(
      (candidate) =>
        !candidate.abortedEarly &&
        candidate.acceptance?.accept === true &&
        candidate.verdict !== undefined &&
        candidate.output !== undefined,
    );

    let totalSpentMicroUsd = 0n;
    let tokensSavedByEarlyKill = 0;
    let costSavedMicroUsd = 0n;

    for (const candidate of candidates) {
      if (candidate.output !== undefined) {
        totalSpentMicroUsd += candidate.output.costMicroUsd;
        if (candidate.abortedEarly) {
          const fullTokens =
            candidate.output.estimatedFullRunTokens ?? candidate.output.tokensUsed * 3;
          const savedTokens = Math.max(0, fullTokens - candidate.output.tokensUsed);
          tokensSavedByEarlyKill += savedTokens;
          const fullCost =
            candidate.output.estimatedFullRunCostMicroUsd ?? candidate.output.costMicroUsd * 3n;
          if (fullCost > candidate.output.costMicroUsd) {
            costSavedMicroUsd += fullCost - candidate.output.costMicroUsd;
          }
        }
      }
    }

    if (passing.length === 0) {
      return {
        raceId,
        mode: "exhausted",
        evcDecision,
        candidates,
        earlyKilledRunnerIds: [...earlyKilledIds],
        tokensSavedByEarlyKill,
        costSavedMicroUsd,
        totalSpentMicroUsd,
      };
    }

    const ranked = [...passing].sort((a, b) => {
      const strongA = a.acceptance?.kind === "verified" ? 1 : 0;
      const strongB = b.acceptance?.kind === "verified" ? 1 : 0;
      if (strongA !== strongB) return strongB - strongA;
      const scoreDiff = (b.verdict?.score ?? 0) - (a.verdict?.score ?? 0);
      if (scoreDiff !== 0) return scoreDiff;
      const diffA = a.output?.files.reduce((acc, f) => acc + f.diffLines, 0) ?? 0;
      const diffB = b.output?.files.reduce((acc, f) => acc + f.diffLines, 0) ?? 0;
      return diffA - diffB;
    });

    const winner = ranked[0];

    let verifiedFusedBundle: FusedPatchBundle | undefined;
    if (this.enablePatchFusion) {
      const candidateFused = fuseVerifiedCandidates(passing);
      if (candidateFused !== undefined) {
        const prodEval = evaluatedById.get(candidateFused.productionSourceRunnerId);
        const testEval = evaluatedById.get(candidateFused.testSourceRunnerId);
        const prodSpec = specById.get(candidateFused.productionSourceRunnerId);
        if (
          prodEval?.output !== undefined &&
          testEval?.output !== undefined &&
          prodSpec !== undefined
        ) {
          const fusedOutput: SpeculativeCandidateOutput = {
            authorId: `fused:${prodEval.output.authorId}+${testEval.output.authorId}`,
            summary:
              `fused production (${prodEval.runnerId}) + tests (${testEval.runnerId}): ` +
              prodEval.output.summary,
            files: candidateFused.files,
            tokensUsed: prodEval.output.tokensUsed + testEval.output.tokensUsed,
            costMicroUsd: prodEval.output.costMicroUsd + testEval.output.costMicroUsd,
            durationMs: Math.max(prodEval.output.durationMs, testEval.output.durationMs),
          };
          try {
            const fusedVerdict = await verifier(fusedOutput, prodSpec);
            const blindFusedOk =
              fusedVerdict.verifierId !== prodEval.output.authorId &&
              fusedVerdict.verifierId !== prodEval.runnerId &&
              fusedVerdict.verifierId !== testEval.output.authorId &&
              fusedVerdict.verifierId !== testEval.runnerId &&
              fusedVerdict.verifierId !== fusedOutput.authorId;
            if (blindFusedOk && decideSwarmAcceptance(fusedVerdict).accept) {
              verifiedFusedBundle = candidateFused;
            }
          } catch {
            // Fused verification failed: fall back cleanly to the best verified single winner.
            verifiedFusedBundle = undefined;
          }
        }
      }
    }

    return {
      raceId,
      mode: verifiedFusedBundle !== undefined ? "fused" : "winner",
      evcDecision,
      ...(winner !== undefined ? { winnerRunnerId: winner.runnerId } : {}),
      ...(verifiedFusedBundle !== undefined ? { fusedBundle: verifiedFusedBundle } : {}),
      candidates,
      earlyKilledRunnerIds: [...earlyKilledIds],
      tokensSavedByEarlyKill,
      costSavedMicroUsd,
      totalSpentMicroUsd,
    };
  }
}

export interface SpeculativeArenaBenchmarkReport {
  readonly tasksEvaluated: number;
  readonly singleRunnerPassRatePct: number;
  readonly arenaPassRatePct: number;
  readonly winRateLiftPct: number;
  readonly earlyKillEvents: number;
  readonly tokensSavedByEarlyKill: number;
  readonly earlyKillTokenSavingsPct: number;
  readonly fusedPatches: number;
}

/**
 * Deterministic simulated benchmark helper quantifying Speculative Arena win-rate lift,
 * early-kill budget savings, and patch fusion frequency over a 20-task engineering suite.
 */
export async function runSpeculativeArenaBenchmark(): Promise<SpeculativeArenaBenchmarkReport> {
  const arena = new SpeculativeArena({ earlyKillScoreThreshold: 92, enablePatchFusion: true });
  const tasksEvaluated = 20;
  let singlePasses = 0;
  let arenaPasses = 0;
  let earlyKillEvents = 0;
  let totalTokensSaved = 0;
  let totalPotentialTokens = 0;
  let fusedPatches = 0;

  for (let i = 0; i < tasksEvaluated; i += 1) {
    const primaryPasses = i % 3 !== 0;
    const fastWinsEarly = i % 4 === 1;
    const complementaryFusion = i % 5 === 2;
    if (primaryPasses) singlePasses += 1;

    const runners: SpeculativeRunnerSpec[] = [
      {
        runnerId: `frontier-${i}`,
        model: "frontier-reasoner",
        strategy: "minimal-patch",
        worktreeBranch: `spec/frontier-${i}`,
        async execute({ signal }): Promise<SpeculativeCandidateOutput> {
          if (fastWinsEarly) {
            await new Promise((resolve) => setTimeout(resolve, 6));
          }
          if (signal.aborted) {
            return {
              authorId: `author-frontier-${i}`,
              summary: "aborted",
              files: [],
              tokensUsed: 3_000,
              costMicroUsd: 9_000n,
              durationMs: 6,
              estimatedFullRunTokens: 24_000,
              estimatedFullRunCostMicroUsd: 72_000n,
            };
          }
          return {
            authorId: `author-frontier-${i}`,
            summary: "minimal production fix",
            files: [
              {
                path: `src/module-${i}.ts`,
                content: `export const fixed${i} = true;`,
                diffLines: 14,
                kind: "production",
              },
              {
                path: `src/module-${i}.basic.test.ts`,
                content: "test('basic', () => {});",
                diffLines: 10,
                kind: "test",
              },
            ],
            tokensUsed: 18_000,
            costMicroUsd: 54_000n,
            durationMs: 12,
          };
        },
      },
      {
        runnerId: `specialist-${i}`,
        model: "code-specialist",
        strategy: "test-first",
        worktreeBranch: `spec/specialist-${i}`,
        async execute({ signal }): Promise<SpeculativeCandidateOutput> {
          if (!fastWinsEarly && !complementaryFusion) {
            await new Promise((resolve) => setTimeout(resolve, 4));
          }
          if (signal.aborted) {
            return {
              authorId: `author-specialist-${i}`,
              summary: "aborted",
              files: [],
              tokensUsed: 2_500,
              costMicroUsd: 5_000n,
              durationMs: 4,
              estimatedFullRunTokens: 20_000,
              estimatedFullRunCostMicroUsd: 40_000n,
            };
          }
          return {
            authorId: `author-specialist-${i}`,
            summary: "test-heavy fix",
            files: [
              {
                path: `src/module-${i}.ts`,
                content: `export const fixed${i} = true; // verbose`,
                diffLines: 38,
                kind: "production",
              },
              {
                path: `src/module-${i}.edge.test.ts`,
                content: "test('edge cases', () => {});",
                diffLines: 42,
                kind: "test",
              },
            ],
            tokensUsed: 16_000,
            costMicroUsd: 32_000n,
            durationMs: 8,
          };
        },
      },
    ];

    const result = await arena.race(
      runners,
      async (_candidate, spec): Promise<BlindCandidateVerdict> => {
        const isPrimary = spec.runnerId.startsWith("frontier-");
        const passed = isPrimary ? primaryPasses : true;
        const score =
          fastWinsEarly && !isPrimary
            ? 96
            : complementaryFusion
              ? isPrimary
                ? 88
                : 86
              : passed
                ? 94
                : 40;
        return {
          verifierId: `blind-verifier-${i}`,
          passed,
          strongVerified: passed,
          strongChecksExpected: true,
          score,
          testCoverageDelta: isPrimary ? 12 : 34,
          notes: passed ? "all checks green" : "regression failed",
        };
      },
      {
        singleRunnerFailureProbability: 0.35,
        failurePenaltyMicroUsd: 400_000n,
        marginalBranchCostMicroUsd: 35_000n,
        maxBranches: 2,
      },
    );

    if (result.mode === "winner" || result.mode === "fused") arenaPasses += 1;
    if (result.mode === "fused") fusedPatches += 1;
    earlyKillEvents += result.earlyKilledRunnerIds.length;
    totalTokensSaved += result.tokensSavedByEarlyKill;
    totalPotentialTokens += 44_000;
  }

  const singleRate = Number(((singlePasses / tasksEvaluated) * 100).toFixed(2));
  const arenaRate = Number(((arenaPasses / tasksEvaluated) * 100).toFixed(2));
  const savingsPct =
    totalPotentialTokens === 0
      ? 0
      : Number(((totalTokensSaved / totalPotentialTokens) * 100).toFixed(2));

  return {
    tasksEvaluated,
    singleRunnerPassRatePct: singleRate,
    arenaPassRatePct: arenaRate,
    winRateLiftPct: Number((arenaRate - singleRate).toFixed(2)),
    earlyKillEvents,
    tokensSavedByEarlyKill: totalTokensSaved,
    earlyKillTokenSavingsPct: savingsPct,
    fusedPatches,
  };
}
