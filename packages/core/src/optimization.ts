import { createId } from "./id.js";
import { EvalRunner, type EvalSuite, type EvalSuiteResult } from "./evals.js";
import { SimulationRunner, type SimulationResult, type SimulationScenario } from "./simulation.js";
import { InMemoryTraceSink, traceEvent } from "./tracing.js";
import { resolveDefaultTraceSink } from "./default-trace-sink.js";
import type { AgentSpec, JsonObject, TraceEvent, TraceSink } from "./types.js";
import type { OmegaRuntime } from "./runtime.js";

export interface AgentOptimizationCandidate {
  readonly id: string;
  readonly agent: AgentSpec;
  readonly description?: string;
  readonly metadata?: JsonObject;
}

export interface AgentOptimizationConstraints {
  readonly minScore?: number;
  readonly minImprovement?: number;
  readonly requireAllPassed?: boolean;
  readonly maxFailedSuites?: number;
  readonly maxFailedScenarios?: number;
}

export interface AgentOptimizationCandidateResult {
  readonly candidate: AgentOptimizationCandidate;
  readonly score: number;
  readonly passed: boolean;
  readonly evalResults: EvalSuiteResult[];
  readonly simulationResults: SimulationResult[];
  readonly violations: string[];
}

export interface AgentOptimizationResult {
  readonly id: string;
  readonly accepted: boolean;
  readonly selected: AgentOptimizationCandidateResult;
  readonly baseline: AgentOptimizationCandidateResult;
  readonly candidates: AgentOptimizationCandidateResult[];
  readonly constraints: Required<AgentOptimizationConstraints>;
  readonly metadata?: JsonObject;
}

export interface AgentOptimizerOptions {
  readonly candidates: readonly AgentOptimizationCandidate[];
  readonly evalSuites?: readonly EvalSuite[];
  readonly simulationScenarios?: readonly SimulationScenario[];
  readonly constraints?: AgentOptimizationConstraints;
  readonly trace?: TraceSink;
  readonly metadata?: JsonObject;
  runtimeFactory(candidate: AgentOptimizationCandidate): OmegaRuntime | Promise<OmegaRuntime>;
}

/** Options for `createModelRouteOptimizationRecommendation`, which proposes a routing policy from traced router calls. */
export interface ModelRouteOptimizationOptions {
  /** The router to analyse. When absent, the router that appears most often in the trace. */
  readonly routerId?: string;
  /**
   * The fewest routed calls needed before anything is recommended.
   *
   * @default 3
   */
  readonly minCalls?: number;
  /**
   * The share of calls that fell back to another route (0 to 1) above which a new provider order is
   * recommended.
   *
   * @default 0.2
   */
  readonly maxFallbackRate?: number;
  /** The id of the recommended policy. When absent, `learned-<router id>-routing-policy`. */
  readonly learnedPolicyId?: string;
}

export interface ModelRouteProviderOptimizationStats {
  readonly providerId: string;
  readonly selected: number;
  readonly firstRanked: number;
  readonly candidateAppearances: number;
  readonly fallbackRecoveries: number;
  readonly fallbackFailures: number;
}

export interface ModelRoutePriorityRecommendation {
  readonly providerId: string;
  readonly priority: number;
  readonly reason: string;
}

export interface ModelRoutePolicyRecommendation {
  readonly id: string;
  readonly priorityWeight: number;
  readonly costWeight: number;
  readonly latencyWeight: number;
  readonly qualityWeight: number;
  readonly capabilityWeight: number;
}

export interface ModelRouteOptimizationRecommendation {
  readonly id: string;
  readonly action: "collect-more-evidence" | "keep-policy" | "consolidate-policy" | "promote-stable-provider";
  readonly routerId: string;
  readonly calls: number;
  readonly routedCalls: number;
  readonly fallbackCalls: number;
  readonly fallbackFailureCount: number;
  readonly fallbackRate: number;
  readonly confidence: number;
  readonly reason: string;
  readonly policyIds: readonly string[];
  readonly selectedProviderIds: readonly string[];
  readonly requiredModalities: readonly string[];
  readonly providerStats: readonly ModelRouteProviderOptimizationStats[];
  readonly recommendedPolicy: ModelRoutePolicyRecommendation;
  readonly routePriorities: readonly ModelRoutePriorityRecommendation[];
  readonly evalGate: {
    readonly kind: "model.route";
    readonly params: JsonObject;
  };
}

export class AgentOptimizer {
  constructor(private readonly options: AgentOptimizerOptions) { assertOptimizerRepeats(options.repeats); }

  async run(): Promise<AgentOptimizationResult> {
    if (this.options.candidates.length === 0) {
      throw new Error("AgentOptimizer requires at least one candidate.");
    }
    if (!this.options.evalSuites?.length && !this.options.simulationScenarios?.length) {
      throw new Error("AgentOptimizer requires at least one eval suite or simulation scenario.");
    }

    const optimizationId = createId("opt");
    const traceId = createId("trace");
    const trace = this.options.trace ?? resolveDefaultTraceSink();
    const constraints = normalizeConstraints(this.options.constraints);
    await trace.record(
      traceEvent(traceId, optimizationId, "optimization.started", {
        candidateCount: this.options.candidates.length,
        evalSuites: this.options.evalSuites?.length ?? 0,
        simulationScenarios: this.options.simulationScenarios?.length ?? 0,
        constraints: constraintsToJson(constraints)
      })
    );

    const results: AgentOptimizationCandidateResult[] = [];
    for (const candidate of this.options.candidates) {
      const result = await this.evaluateCandidate(candidate, constraints);
      results.push(result);
      await trace.record(
        traceEvent(traceId, optimizationId, "optimization.candidate.finished", {
          candidateId: candidate.id,
          agentId: candidate.agent.id,
          score: result.score,
          passed: result.passed,
          violations: result.violations
        })
      );
    }

    const baseline = results[0]!;
    const selected = selectCandidate(results, baseline, constraints);
    const accepted = selected.candidate.id !== baseline.candidate.id;
    const output: AgentOptimizationResult = {
      id: optimizationId,
      accepted,
      selected,
      baseline,
      candidates: results,
      constraints,
      ...(this.options.metadata !== undefined ? { metadata: this.options.metadata } : {})
    };

    await trace.record(
      traceEvent(traceId, optimizationId, "optimization.finished", {
        accepted,
        selectedCandidateId: selected.candidate.id,
        baselineCandidateId: baseline.candidate.id,
        selectedScore: selected.score,
        baselineScore: baseline.score
      })
    );

    return output;
  }

  private async evaluateCandidate(
    candidate: AgentOptimizationCandidate,
    constraints: Required<AgentOptimizationConstraints>
  ): Promise<AgentOptimizationCandidateResult> {
    const runtime = await this.options.runtimeFactory(candidate);
    const evalResults: EvalSuiteResult[] = [];
    for (const suite of this.options.evalSuites ?? []) {
      evalResults.push(await new EvalRunner({ runtime, agent: candidate.agent }).runSuite(suite, optimizerEvalRunOptions(this.options.repeats)));
    }

    const simulationResults: SimulationResult[] = [];
    for (const scenario of this.options.simulationScenarios ?? []) {
      simulationResults.push(await new SimulationRunner({ runtime, agent: candidate.agent }).runScenario(scenario));
    }

    const score = average([...evalResults.map((result) => result.score), ...simulationResults.map((result) => result.score)]);
    const violations = constraintViolations(evalResults, simulationResults, score, constraints);
    return {
      candidate,
      score,
      passed: violations.length === 0,
      evalResults,
      simulationResults,
      violations
    };
  }
}

export function summarizeOptimizationResult(result: AgentOptimizationResult): JsonObject {
  return {
    id: result.id,
    accepted: result.accepted,
    selectedCandidateId: result.selected.candidate.id,
    selectedAgentId: result.selected.candidate.agent.id,
    selectedScore: result.selected.score,
    baselineCandidateId: result.baseline.candidate.id,
    baselineScore: result.baseline.score,
    constraints: constraintsToJson(result.constraints), ...optimizationRepeatsToJson(result.candidates),
    candidates: result.candidates.map((candidateResult) => ({
      id: candidateResult.candidate.id,
      agentId: candidateResult.candidate.agent.id,
      score: candidateResult.score,
      passed: candidateResult.passed,
      violations: candidateResult.violations,
      evals: candidateResult.evalResults.map((evalResult) => ({
        id: evalResult.id,
        passed: evalResult.passed,
        score: evalResult.score, ...repeatedCasesToJson(evalResult.caseResults)
      })),
      simulations: candidateResult.simulationResults.map((simulationResult) => ({
        id: simulationResult.id,
        passed: simulationResult.passed,
        score: simulationResult.score
      }))
    }))
  };
}

export function createModelRouteOptimizationRecommendation(
  events: readonly TraceEvent[],
  options: ModelRouteOptimizationOptions = {}
): ModelRouteOptimizationRecommendation {
  const minCalls = options.minCalls ?? 3;
  const maxFallbackRate = options.maxFallbackRate ?? 0.2;
  const evidence = modelRouteOptimizationEvidence(events);
  const routerId = options.routerId ?? mostCommon(evidence.map((item) => item.routerId).filter((value): value is string => value !== undefined)) ?? "model-router";
  const routed = evidence.filter((item) => item.routerId === routerId);
  const policyIds = uniqueStrings(routed.map((item) => item.policyId).filter((value): value is string => value !== undefined));
  const selectedProviderIds = uniqueStrings(routed.map((item) => item.selectedProviderId).filter((value): value is string => value !== undefined));
  const requiredModalities = uniqueStrings(routed.flatMap((item) => item.requiredModalities));
  const providerStats = modelRouteProviderOptimizationStats(routed);
  const fallbackCalls = routed.filter((item) => item.fallbackFailures.length > 0).length;
  const fallbackFailureCount = routed.reduce((sum, item) => sum + item.fallbackFailures.length, 0);
  const fallbackRate = routed.length === 0 ? 0 : fallbackCalls / routed.length;
  const preferredProvider = providerStats
    .filter((provider) => provider.fallbackRecoveries > 0 || provider.selected > 0)
    .sort((left, right) =>
      right.fallbackRecoveries - left.fallbackRecoveries ||
      right.selected - left.selected ||
      right.candidateAppearances - left.candidateAppearances ||
      left.providerId.localeCompare(right.providerId)
    )[0];
  const learnedPolicyId = options.learnedPolicyId ?? `learned-${slugId(routerId)}-routing-policy`;
  const recommendedPolicy: ModelRoutePolicyRecommendation = {
    id: learnedPolicyId,
    priorityWeight: 1,
    costWeight: 0.1,
    latencyWeight: 0.01,
    qualityWeight: 0.5,
    capabilityWeight: 0.1
  };

  let action: ModelRouteOptimizationRecommendation["action"] = "keep-policy";
  let reason = `Route policy ${policyIds[0] ?? "unknown"} is within fallback budget.`;
  let routePriorities: ModelRoutePriorityRecommendation[] = [];

  if (routed.length < minCalls) {
    action = "collect-more-evidence";
    reason = `Only ${routed.length}/${minCalls} routed call(s) were available for ${routerId}.`;
  } else if (fallbackRate > maxFallbackRate && preferredProvider !== undefined) {
    action = "promote-stable-provider";
    reason = `Fallback rate ${fallbackRate.toFixed(3)} exceeded ${maxFallbackRate.toFixed(3)}; promote ${preferredProvider.providerId} based on recovered routes.`;
    routePriorities = [
      {
        providerId: preferredProvider.providerId,
        priority: 10,
        reason: `${preferredProvider.providerId} recovered ${preferredProvider.fallbackRecoveries} fallback route(s) and was selected ${preferredProvider.selected} time(s).`
      },
      ...providerStats
        .filter((provider) => provider.providerId !== preferredProvider.providerId)
        .map((provider) => ({
          providerId: provider.providerId,
          priority: Math.max(0, provider.selected - provider.fallbackFailures),
          reason: `${provider.providerId} was selected ${provider.selected} time(s) with ${provider.fallbackFailures} fallback failure(s).`
        }))
    ];
  } else if (policyIds.length > 1) {
    action = "consolidate-policy";
    reason = `Router ${routerId} used ${policyIds.length} policies; consolidate route gates before learning finer weights.`;
  }

  return {
    id: createId("model_route_opt"),
    action,
    routerId,
    calls: evidence.length,
    routedCalls: routed.length,
    fallbackCalls,
    fallbackFailureCount,
    fallbackRate,
    confidence: modelRouteOptimizationConfidence(routed.length, fallbackRate),
    reason,
    policyIds,
    selectedProviderIds,
    requiredModalities,
    providerStats,
    recommendedPolicy,
    routePriorities,
    evalGate: modelRouteOptimizationEvalGate(routerId, recommendedPolicy.id, routePriorities, selectedProviderIds)
  };
}

function normalizeConstraints(constraints: AgentOptimizationConstraints = {}): Required<AgentOptimizationConstraints> {
  return {
    minScore: constraints.minScore ?? 0,
    minImprovement: constraints.minImprovement ?? 0,
    requireAllPassed: constraints.requireAllPassed ?? true,
    maxFailedSuites: constraints.maxFailedSuites ?? 0,
    maxFailedScenarios: constraints.maxFailedScenarios ?? 0
  };
}

function selectCandidate(
  results: readonly AgentOptimizationCandidateResult[],
  baseline: AgentOptimizationCandidateResult,
  constraints: Required<AgentOptimizationConstraints>
): AgentOptimizationCandidateResult {
  const viable = results
    .filter((result) => result.passed)
    .filter((result) => result.score >= baseline.score + constraints.minImprovement)
    .sort((a, b) => b.score - a.score);
  return viable[0] ?? baseline;
}

function constraintViolations(
  evalResults: readonly EvalSuiteResult[],
  simulationResults: readonly SimulationResult[],
  score: number,
  constraints: Required<AgentOptimizationConstraints>
): string[] {
  const violations: string[] = [];
  const failedSuites = evalResults.filter((result) => !result.passed).length;
  const failedScenarios = simulationResults.filter((result) => !result.passed).length;

  if (score < constraints.minScore) {
    violations.push(`score ${score.toFixed(3)} below minScore ${constraints.minScore.toFixed(3)}`);
  }
  if (failedSuites > constraints.maxFailedSuites) {
    violations.push(`failed eval suites ${failedSuites} above maxFailedSuites ${constraints.maxFailedSuites}`);
  }
  if (failedScenarios > constraints.maxFailedScenarios) {
    violations.push(`failed simulations ${failedScenarios} above maxFailedScenarios ${constraints.maxFailedScenarios}`);
  }
  if (constraints.requireAllPassed && (failedSuites > 0 || failedScenarios > 0)) {
    violations.push("all eval suites and simulations must pass");
  }

  return violations;
}

function constraintsToJson(constraints: Required<AgentOptimizationConstraints>): JsonObject {
  return {
    minScore: constraints.minScore,
    minImprovement: constraints.minImprovement,
    requireAllPassed: constraints.requireAllPassed,
    maxFailedSuites: constraints.maxFailedSuites,
    maxFailedScenarios: constraints.maxFailedScenarios
  };
}

interface ModelRouteOptimizationEvidence {
  readonly turn: number;
  readonly providerId: string | undefined;
  readonly requiredModalities: readonly string[];
  readonly routerId: string | undefined;
  readonly selectedProviderId: string | undefined;
  readonly policyId: string | undefined;
  readonly candidateProviderIds: readonly string[];
  readonly rankedProviderIds: readonly string[];
  readonly fallbackFailures: readonly string[];
}

function modelRouteOptimizationEvidence(events: readonly TraceEvent[]): ModelRouteOptimizationEvidence[] {
  const requests = new Map<number, TraceEvent>();
  for (const event of events) {
    if (event.kind === "model.requested") {
      const turn = numberField(event.data.turn);
      if (turn !== undefined) {
        requests.set(turn, event);
      }
    }
  }

  return events
    .filter((event) => event.kind === "model.responded")
    .map((event) => {
      const turn = numberField(event.data.turn) ?? 0;
      const request = requests.get(turn);
      const route = objectField(event.data.modelRouter);
      return {
        turn,
        providerId: stringField(request?.data.providerId),
        requiredModalities: stringList(request?.data.requiredModalities),
        routerId: stringField(route?.routerId),
        selectedProviderId: stringField(route?.providerId),
        policyId: stringField(route?.policyId),
        candidateProviderIds: stringList(route?.candidateProviderIds),
        rankedProviderIds: stringList(route?.rankedProviderIds),
        fallbackFailures: stringList(route?.fallbackFailures)
      };
    });
}

function modelRouteProviderOptimizationStats(
  evidence: readonly ModelRouteOptimizationEvidence[]
): ModelRouteProviderOptimizationStats[] {
  const stats = new Map<string, {
    selected: number;
    firstRanked: number;
    candidateAppearances: number;
    fallbackRecoveries: number;
    fallbackFailures: number;
  }>();
  const ensure = (providerId: string) => {
    let current = stats.get(providerId);
    if (!current) {
      current = { selected: 0, firstRanked: 0, candidateAppearances: 0, fallbackRecoveries: 0, fallbackFailures: 0 };
      stats.set(providerId, current);
    }
    return current;
  };

  for (const item of evidence) {
    for (const providerId of item.candidateProviderIds) {
      ensure(providerId).candidateAppearances += 1;
    }
    const firstRanked = item.rankedProviderIds[0];
    if (firstRanked !== undefined) {
      ensure(firstRanked).firstRanked += 1;
    }
    if (item.selectedProviderId !== undefined) {
      const selected = ensure(item.selectedProviderId);
      selected.selected += 1;
      if (item.fallbackFailures.length > 0) {
        selected.fallbackRecoveries += 1;
      }
    }
    for (const failure of item.fallbackFailures) {
      const providerId = fallbackFailureProviderId(failure, item);
      if (providerId) {
        ensure(providerId).fallbackFailures += 1;
      }
    }
  }

  return [...stats.entries()]
    .map(([providerId, value]) => ({ providerId, ...value }))
    .sort((left, right) => left.providerId.localeCompare(right.providerId));
}

/**
 * The route a fallback failure (`<providerId>: <reason>`) belongs to. Provider ids may contain colons
 * (`openai:gpt-4o-mini`), so the longest id this call knew about that the failure starts with wins;
 * only a failure naming no known id falls back to the text before its first colon.
 */
function fallbackFailureProviderId(failure: string, item: ModelRouteOptimizationEvidence): string | undefined {
  const text = failure.trim();
  const known = [...item.candidateProviderIds, ...item.rankedProviderIds, ...(item.selectedProviderId !== undefined ? [item.selectedProviderId] : [])];
  let best: string | undefined;
  for (const id of known) {
    if ((text === id || text.startsWith(`${id}:`)) && (best === undefined || id.length > best.length)) {
      best = id;
    }
  }
  return best ?? (text.split(":")[0]?.trim() || undefined);
}

function modelRouteOptimizationEvalGate(
  routerId: string,
  policyId: string,
  routePriorities: readonly ModelRoutePriorityRecommendation[],
  selectedProviderIds: readonly string[]
): ModelRouteOptimizationRecommendation["evalGate"] {
  const preferredProviderId = routePriorities[0]?.providerId ?? selectedProviderIds[0];
  return {
    kind: "model.route",
    params: {
      routerId,
      policyId,
      maxAttempts: 1,
      maxFallbackFailures: 0,
      ...(preferredProviderId !== undefined ? { rankedProviderIds: [preferredProviderId] } : {})
    }
  };
}

function modelRouteOptimizationConfidence(routedCalls: number, fallbackRate: number): number {
  return Math.min(0.95, Number((0.35 + Math.min(routedCalls, 10) * 0.04 + fallbackRate * 0.2).toFixed(3)));
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function objectField(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function mostCommon(values: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))[0]?.[0];
}

function slugId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "router";
}

function average(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

// The option repeats adds, merged into `AgentOptimizerOptions` above.
export interface AgentOptimizerOptions {
  /**
   * How many times each case of each eval suite runs, per candidate, as `EvalRunner.runSuite`'s `repeats`:
   * a repeated case scores the mean of its runs and passes only when every run passed, so a candidate's
   * score and constraints rest on the means. Simulation scenarios still run once per candidate.
   *
   * @default 1
   */
  readonly repeats?: number;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { assertOptimizerRepeats, optimizationRepeatsToJson, optimizerEvalRunOptions, repeatedCasesToJson } from "./eval-repeats.js";
