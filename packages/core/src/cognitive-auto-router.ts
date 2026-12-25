/**
 * Zero-Flag Expected Value of Computation (EVC) Cognitive Auto-Router.
 *
 * Deterministically maps any natural-language user prompt + lightweight workspace signals onto
 * the optimal execution tier (`solo_fast`, `solo_apex`, `advisor_watch`, `society_leased`,
 * `society_deliberation`) in <50 ms without requiring an LLM call or manual CLI flags, and
 * supports closed-loop mid-flight promotion on stagnation, policy risk, refusal, or effort drop.
 */

/** Execution tiers ordered from lowest latency/cost to highest cognitive investment. */
export type CognitiveExecutionTier =
  "solo_fast" | "solo_apex" | "advisor_watch" | "society_leased" | "society_deliberation";

/** Lightweight workspace context passed to the zero-flag EVC router. */
export interface CognitiveWorkspaceSignals {
  readonly dirtyFiles?: number;
  readonly changedFiles?: number;
  readonly fileCount?: number;
  readonly mentionedFiles?: readonly string[];
  readonly hasTests?: boolean;
  readonly historicalFailRate?: number;
  readonly availableModels?: readonly string[];
  readonly hasBrowserTools?: boolean;
  readonly hasComputerUseTools?: boolean;
}

/** Input to `routeTaskCognitively`. */
export interface CognitiveRoutingInput {
  readonly prompt: string;
  readonly workspaceSignals?: CognitiveWorkspaceSignals;
  /** Weight penalizing expected wall-clock latency cost (default: 0.25). */
  readonly latencyWeight?: number;
  /** Weight penalizing expected token/compute cost (default: 0.20). */
  readonly costWeight?: number;
}

/** Deterministic feature vector extracted from the prompt and workspace signals. */
export interface CognitiveTaskFeatures {
  readonly scope: number;
  readonly mutationRisk: number;
  readonly ambiguity: number;
  readonly decomposability: number;
  readonly highStakes: number;
  readonly requiredCapabilities: readonly string[];
}

/** Structured, transparent routing decision emitted by the EVC router. */
export interface CognitiveRoutingDecision {
  readonly tier: CognitiveExecutionTier;
  readonly evcScore: number;
  readonly tierScores: Readonly<Record<CognitiveExecutionTier, number>>;
  readonly confidence: number;
  readonly reasons: readonly string[];
  readonly requiredCapabilities: readonly string[];
  readonly suggestedApex: boolean;
  readonly suggestedDeliberation: boolean;
  readonly latencyMs: number;
}

/** Runtime anomaly signal that can trigger mid-flight tier promotion. */
export interface CognitiveEscalationSignal {
  readonly kind:
    | "stagnation"
    | "policy_violation"
    | "provider_refusal"
    | "effort_drop"
    | "repeated_test_failure";
  readonly detail?: string;
}

/** Options for `createCognitiveAutoRouter`. */
export interface CognitiveAutoRouterOptions {
  readonly latencyWeight?: number;
  readonly costWeight?: number;
  readonly defaultWorkspaceSignals?: CognitiveWorkspaceSignals;
}

/** Stateful zero-flag EVC cognitive router interface. */
export interface CognitiveAutoRouter {
  route(input: CognitiveRoutingInput): CognitiveRoutingDecision;
  promote(
    current: CognitiveExecutionTier,
    signal: CognitiveEscalationSignal,
    options?: { readonly availableModels?: readonly string[] },
  ): CognitiveExecutionTier;
}

const TIER_ORDER: readonly CognitiveExecutionTier[] = [
  "solo_fast",
  "solo_apex",
  "advisor_watch",
  "society_leased",
  "society_deliberation",
];

const TIER_LATENCY_COST: Readonly<Record<CognitiveExecutionTier, number>> = {
  solo_fast: 0.05,
  solo_apex: 0.22,
  advisor_watch: 0.42,
  society_leased: 0.52,
  society_deliberation: 0.72,
};

const TIER_TOKEN_COST: Readonly<Record<CognitiveExecutionTier, number>> = {
  solo_fast: 0.05,
  solo_apex: 0.24,
  advisor_watch: 0.45,
  society_leased: 0.62,
  society_deliberation: 0.85,
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function containsAnyKeyword(lower: string, keywords: readonly string[]): boolean {
  for (const kw of keywords) {
    if (lower.includes(kw)) return true;
  }
  return false;
}

/**
 * Deterministically extract task scope, mutation risk, ambiguity, decomposability, stakes,
 * and required capabilities from a user prompt and lightweight workspace signals.
 */
export function extractCognitiveFeatures(input: CognitiveRoutingInput): CognitiveTaskFeatures {
  const prompt = input.prompt.trim();
  const lower = prompt.toLowerCase();
  const ws = input.workspaceSignals;

  const isReadOnlyQuestion =
    containsAnyKeyword(lower, [
      "explain ",
      "what is ",
      "what does ",
      "how does ",
      "summarize ",
      "where is ",
      "list ",
      "show me ",
    ]) &&
    !containsAnyKeyword(lower, [
      "fix ",
      "implement ",
      "refactor",
      "migrate",
      "edit ",
      "update ",
      "delete ",
      "deploy",
      "rewrite",
      "build ",
      "add ",
    ]);

  const isMutating = containsAnyKeyword(lower, [
    "fix ",
    "implement",
    "refactor",
    "migrate",
    "rewrite",
    "build ",
    "create ",
    "update ",
    "add ",
    "delete ",
    "remove ",
    "patch ",
    "wire ",
  ]);

  const isHighStakes = containsAnyKeyword(lower, [
    "security",
    "auth",
    "billing",
    "payment",
    "production",
    "database",
    "schema",
    "migration",
    "cryptograph",
    "secret",
    "permission",
    "access control",
    "mission-critical",
    "audit",
  ]);

  const isMultiModule = containsAnyKeyword(lower, [
    "across all",
    "multiple packages",
    "end-to-end",
    "parallel",
    "multi-file",
    "monorepo",
    "entire ",
    "full-stack",
    "refactor ",
    "redesign",
    "architecture",
  ]);

  const isAmbiguous =
    containsAnyKeyword(lower, [
      "tradeoff",
      "design ",
      "architect",
      "best approach",
      "compare ",
      "evaluate ",
      "investigate",
      "root cause",
      "why is ",
      "flaky",
      "intermittent",
    ]) ||
    (prompt.length < 35 && isMutating);

  const mentionedCount = ws?.mentionedFiles?.length ?? 0;
  const dirtyCount = ws?.dirtyFiles ?? ws?.changedFiles ?? 0;
  const historicalFailRate = clamp01(ws?.historicalFailRate ?? 0);

  let scope = isReadOnlyQuestion ? 0.1 : isMutating ? 0.45 : 0.25;
  if (mentionedCount >= 3 || dirtyCount >= 4) scope += 0.35;
  else if (mentionedCount >= 2 || dirtyCount >= 2) scope += 0.2;
  if (isMultiModule) scope += 0.3;
  if (prompt.length > 260) scope += 0.1;

  let mutationRisk = isReadOnlyQuestion ? 0.05 : isMutating ? 0.4 : 0.15;
  if (isHighStakes) mutationRisk += 0.4;
  if (ws?.hasTests === false && isMutating) mutationRisk += 0.1;
  if (historicalFailRate > 0.25) mutationRisk += 0.2;

  let ambiguity = isAmbiguous ? 0.65 : isReadOnlyQuestion ? 0.1 : 0.25;
  if (historicalFailRate > 0.35) ambiguity += 0.15;

  let decomposability = isMultiModule ? 0.78 : mentionedCount >= 3 ? 0.65 : 0.18;
  if (containsAnyKeyword(lower, [" and ", " plus ", " also ", " as well as "]) && isMutating) {
    decomposability += 0.15;
  }

  let highStakes = isHighStakes ? 0.85 : isMutating ? 0.35 : 0.1;
  if (containsAnyKeyword(lower, ["verify", "adversarial", "critical", "sota", "consensus"])) {
    highStakes += 0.2;
  }

  const capabilities: string[] = [];
  if (
    containsAnyKeyword(lower, [
      "http://",
      "https://",
      "website",
      "webpage",
      "browser",
      "playwright",
      "screenshot",
      "scrape",
      "dom",
      "web app",
      "live ui",
    ])
  ) {
    capabilities.push("browser");
  }
  if (
    containsAnyKeyword(lower, [
      "desktop",
      "gui",
      "native window",
      "click on screen",
      "mac app",
      "computer use",
      "operating system",
    ])
  ) {
    capabilities.push("computer-use");
  }
  if (
    containsAnyKeyword(lower, [
      ".mp3",
      ".wav",
      ".m4a",
      ".mp4",
      "audio",
      "transcribe",
      "podcast",
      "youtube",
      "video",
    ])
  ) {
    capabilities.push("audio");
  }
  if (
    containsAnyKeyword(lower, [
      ".png",
      ".jpg",
      ".jpeg",
      ".webp",
      "image",
      "diagram",
      "screenshot",
      "visual",
    ])
  ) {
    capabilities.push("vision");
  }
  if (containsAnyKeyword(lower, ["mcp", "connector", "slack", "jira", "linear", "notion"])) {
    capabilities.push("mcp");
  }
  if (containsAnyKeyword(lower, ["sql", "postgres", "sqlite", "database", "migration"])) {
    capabilities.push("database");
  }
  if (isHighStakes) {
    capabilities.push("security");
  }

  return {
    scope: clamp01(scope),
    mutationRisk: clamp01(mutationRisk),
    ambiguity: clamp01(ambiguity),
    decomposability: clamp01(decomposability),
    highStakes: clamp01(highStakes),
    requiredCapabilities: [...new Set(capabilities)],
  };
}

function predictedPassProbability(
  tier: CognitiveExecutionTier,
  f: CognitiveTaskFeatures,
  distinctModelCount: number,
): number {
  const difficulty = clamp01(
    0.35 * f.scope + 0.3 * f.mutationRisk + 0.2 * f.ambiguity + 0.15 * f.highStakes,
  );
  switch (tier) {
    case "solo_fast":
      return clamp01(0.96 - 0.78 * difficulty);
    case "solo_apex":
      return clamp01(0.97 - 0.42 * difficulty + 0.08 * (1 - f.decomposability));
    case "advisor_watch":
      return clamp01(0.95 - 0.24 * difficulty + 0.12 * f.ambiguity);
    case "society_leased":
      return clamp01(0.84 - 0.26 * difficulty + 0.18 * f.decomposability - 0.12 * f.highStakes);
    case "society_deliberation": {
      const diversityBonus = distinctModelCount >= 2 ? 0.16 : -0.25;
      return clamp01(0.92 - 0.08 * difficulty + 0.14 * f.highStakes + diversityBonus);
    }
  }
}

/**
 * Compute the Expected Value of Computation across all 5 tiers and select the optimal
 * zero-flag execution tier in <50 ms.
 */
export function routeTaskCognitively(input: CognitiveRoutingInput): CognitiveRoutingDecision {
  const start = performance.now();
  const f = extractCognitiveFeatures(input);
  const latencyWeight = input.latencyWeight ?? 0.25;
  const costWeight = input.costWeight ?? 0.2;
  const availableModels = input.workspaceSignals?.availableModels ?? [];
  const distinctModels = new Set(
    availableModels.map((m) => m.trim().toLowerCase()).filter(Boolean),
  );
  const distinctModelCount = distinctModels.size;

  const taskValue =
    0.6 + 1.4 * clamp01(0.4 * f.highStakes + 0.35 * f.mutationRisk + 0.25 * f.scope);

  const scores: Record<CognitiveExecutionTier, number> = {
    solo_fast: 0,
    solo_apex: 0,
    advisor_watch: 0,
    society_leased: 0,
    society_deliberation: 0,
  };

  for (const tier of TIER_ORDER) {
    const pPass = predictedPassProbability(tier, f, distinctModelCount);
    const evc =
      pPass * taskValue -
      latencyWeight * TIER_LATENCY_COST[tier] -
      costWeight * TIER_TOKEN_COST[tier];
    scores[tier] = Number(evc.toFixed(4));
  }

  let bestTier: CognitiveExecutionTier = "solo_fast";
  let bestScore = scores.solo_fast;
  let secondBestScore = Number.NEGATIVE_INFINITY;

  for (const tier of TIER_ORDER) {
    const score = scores[tier];
    if (score > bestScore) {
      secondBestScore = bestScore;
      bestScore = score;
      bestTier = tier;
    } else if (tier !== bestTier && score > secondBestScore) {
      secondBestScore = score;
    }
  }

  if (bestTier === "society_deliberation" && distinctModelCount < 2) {
    bestTier = f.decomposability >= 0.65 ? "society_leased" : "advisor_watch";
    bestScore = scores[bestTier];
  }

  const margin = Number.isFinite(secondBestScore) ? Math.max(0, bestScore - secondBestScore) : 0.25;
  const confidence = Number(clamp01(0.55 + margin * 1.5).toFixed(3));

  const reasons: string[] = [];
  if (bestTier === "solo_fast") {
    reasons.push("low scope and mutation risk favor immediate single-turn fast path");
  } else if (bestTier === "solo_apex") {
    reasons.push("code mutation warrants Apex verification (B1/B2/B3 falsifier)");
  } else if (bestTier === "advisor_watch") {
    reasons.push("elevated ambiguity or stakes benefit from an orthogonal advisor pass");
  } else if (bestTier === "society_leased") {
    reasons.push("high decomposability favors parallel leased multi-agent execution");
  } else {
    reasons.push(
      `high-stakes task with ${distinctModelCount} distinct models favors N-agent deliberation`,
    );
  }
  if (f.requiredCapabilities.length > 0) {
    reasons.push(`detected capabilities: ${f.requiredCapabilities.join(", ")}`);
  }

  const latencyMs = Number(Math.max(0, performance.now() - start).toFixed(3));

  return {
    tier: bestTier,
    evcScore: bestScore,
    tierScores: scores,
    confidence,
    reasons,
    requiredCapabilities: f.requiredCapabilities,
    suggestedApex: bestTier !== "solo_fast",
    suggestedDeliberation: bestTier === "society_deliberation",
    latencyMs,
  };
}

/**
 * Closed-loop mid-flight tier promotion when a run encounters stagnation, policy violations,
 * provider refusals, silent effort drops, or repeated test failures.
 */
export function promoteCognitiveTier(
  current: CognitiveExecutionTier,
  signal: CognitiveEscalationSignal,
  options?: { readonly availableModels?: readonly string[] },
): CognitiveExecutionTier {
  const distinctModels = new Set(
    (options?.availableModels ?? []).map((m) => m.trim().toLowerCase()).filter(Boolean),
  ).size;

  if (signal.kind === "provider_refusal" || signal.kind === "effort_drop") {
    if (distinctModels >= 2) return "society_deliberation";
    return current === "solo_fast" || current === "solo_apex" ? "advisor_watch" : current;
  }

  if (signal.kind === "policy_violation") {
    if (current === "solo_fast" || current === "solo_apex") return "advisor_watch";
    return distinctModels >= 2 ? "society_deliberation" : "advisor_watch";
  }

  switch (current) {
    case "solo_fast":
      return "solo_apex";
    case "solo_apex":
      return "advisor_watch";
    case "advisor_watch":
      return distinctModels >= 2 ? "society_deliberation" : "society_leased";
    case "society_leased":
      return distinctModels >= 2 ? "society_deliberation" : "society_leased";
    case "society_deliberation":
      return "society_deliberation";
  }
}

/** Create a reusable `CognitiveAutoRouter` with optional default weights and workspace signals. */
export function createCognitiveAutoRouter(
  options: CognitiveAutoRouterOptions = {},
): CognitiveAutoRouter {
  return {
    route(input: CognitiveRoutingInput): CognitiveRoutingDecision {
      return routeTaskCognitively({
        ...input,
        ...(input.latencyWeight === undefined && options.latencyWeight !== undefined
          ? { latencyWeight: options.latencyWeight }
          : {}),
        ...(input.costWeight === undefined && options.costWeight !== undefined
          ? { costWeight: options.costWeight }
          : {}),
        ...(options.defaultWorkspaceSignals !== undefined
          ? {
              workspaceSignals: {
                ...options.defaultWorkspaceSignals,
                ...input.workspaceSignals,
              },
            }
          : {}),
      });
    },
    promote(current, signal, promoteOptions) {
      return promoteCognitiveTier(current, signal, {
        ...(promoteOptions?.availableModels !== undefined
          ? { availableModels: promoteOptions.availableModels }
          : options.defaultWorkspaceSignals?.availableModels !== undefined
            ? { availableModels: options.defaultWorkspaceSignals.availableModels }
            : {}),
      });
    },
  };
}

const attachedAutoRouters = new WeakMap<object, CognitiveAutoRouter>();

/** Attach a `CognitiveAutoRouter` to an options/config carrier without widening existing interfaces. */
export function withCognitiveAutoRouter<T extends object>(
  target: T,
  router: CognitiveAutoRouter,
): T {
  const copy = { ...target };
  attachedAutoRouters.set(copy, router);
  return copy;
}

/** Retrieve a `CognitiveAutoRouter` previously attached via `withCognitiveAutoRouter`. */
export function getCognitiveAutoRouter(
  target: object | undefined,
): CognitiveAutoRouter | undefined {
  return target !== undefined ? attachedAutoRouters.get(target) : undefined;
}
