/**
 * Headless Swarm Coordinator policy, role-aware per-worker model & effort routing,
 * Coordinator-First off-main-thread execution enforcement, and shared `SwarmTreeNode`
 * representation consumed 1:1 by Omega CLI/TUI and `@ohm` (Console Swarm Fabric).
 *
 * Pure leaf module: imports only `../own-fields.js` (zero CLI-only imports, zero prototype reads).
 *
 * @module society-coordination/swarm-coordinator
 */

import { ownField } from "../own-fields.js";

// ---------------------------------------------------------------------------
// 1. Per-Worker Model & Effort Routing (Role-Aware Defaults)
// ---------------------------------------------------------------------------

/** Canonical reasoning effort levels supported across Swarm workers. */
export type SwarmEffortLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "off";

/** Ordered list of valid Swarm worker effort levels. */
export const SWARM_EFFORT_LEVELS: readonly SwarmEffortLevel[] = Object.freeze([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "off",
]);

/** Canonical Swarm role buckets for automatic role-aware routing. */
export type SwarmCanonicalRole =
  | "coordinator"
  | "architect"
  | "implementer"
  | "reviewer"
  | "verifier"
  | "researcher"
  | "explorer"
  | "reader"
  | "docs"
  | "general";

/** Coarse compute tier assigned to each Swarm role. */
export type SwarmEffortTier = "deep" | "balanced" | "fast";

/** Structured warning codes emitted when an operator explicitly opts into risky effort levels. */
export type SwarmRouteWarningCode = "max-effort-cost-and-timeout-risk";

/** Structured effort guardrail warning (never silently escalates to `max`). */
export interface SwarmRouteWarning {
  readonly code: SwarmRouteWarningCode;
  readonly severity: "warning";
  readonly message: string;
  readonly recommendedEffort: "high";
}

/** Configured provider candidate in the active session pool. */
export interface SwarmProviderCandidate {
  readonly id: string;
  readonly model?: string;
  readonly family?: string;
  readonly tier?: "flagship" | "balanced" | "fast";
  readonly available?: boolean;
}

/** Explicit operator/runtime override for a worker id, role name, or `"all"`. */
export interface SwarmMemberRouteOverride {
  readonly model?: string;
  readonly effort?: SwarmEffortLevel;
}

/** Input specification for resolving a single worker's model and reasoning effort. */
export interface SwarmMemberRouteSpec {
  readonly memberId?: string;
  readonly role?: string;
  /** Explicit per-worker model override (highest precedence). */
  readonly model?: string;
  /** Explicit per-worker effort override (highest precedence; accepts aliases). */
  readonly effort?: string;
  /** Active/base session model id used as fallback. */
  readonly baseModel: string;
  /** Active/base session effort used as fallback for `general` roles. */
  readonly baseEffort?: string;
  /** Operator overrides keyed by worker id, `@worker`, role name, or `"all"`/`"*"`. */
  readonly overrides?: Readonly<Record<string, SwarmMemberRouteOverride>>;
  /** Configured providers available for fast-tier & cross-family verifier routing. */
  readonly availableProviders?: readonly SwarmProviderCandidate[];
  /** Select a different provider family for `verifier`/`reviewer` when available (default true). */
  readonly crossFamilyVerifier?: boolean;
  /** Implementer model id so verifier/reviewer avoids the same model family when possible. */
  readonly implementerModel?: string;
}

/** Resolved route provenance for a worker's model selection. */
export type SwarmModelSource =
  | "explicit"
  | "worker-override"
  | "role-override"
  | "cross-family-verifier"
  | "fast-tier-pool"
  | "base";

/** Resolved route provenance for a worker's reasoning effort selection. */
export type SwarmEffortSource =
  "explicit" | "worker-override" | "role-override" | "role-default" | "base";

/** Fully resolved model & effort routing decision for one Swarm worker. */
export interface ResolvedSwarmMemberRoute {
  readonly role: SwarmCanonicalRole;
  readonly rawRole: string;
  readonly model: string;
  readonly effort: SwarmEffortLevel;
  readonly tier: SwarmEffortTier;
  readonly modelSource: SwarmModelSource;
  readonly effortSource: SwarmEffortSource;
  readonly crossFamilySelected: boolean;
  readonly warning?: SwarmRouteWarning;
}

/** Effort warning emitted whenever `"max"` is explicitly requested. */
export const SWARM_MAX_EFFORT_WARNING: SwarmRouteWarning = Object.freeze({
  code: "max-effort-cost-and-timeout-risk",
  severity: "warning",
  message:
    'Effort "max" significantly increases latency, token cost, and timeout risk; recommended default "high" is advised unless deep exhaustive reasoning is explicitly needed.',
  recommendedEffort: "high",
});

/** Roles that default to `"high"` engineering effort. */
const DEEP_ROLES: ReadonlySet<SwarmCanonicalRole> = new Set([
  "coordinator",
  "architect",
  "implementer",
  "reviewer",
  "verifier",
]);

/** Roles that default to fast/lightweight `"low"` effort and fast-tier pool models when available. */
const FAST_ROLES: ReadonlySet<SwarmCanonicalRole> = new Set(["explorer", "reader", "docs"]);

/** Roles that may pull from the fast/balanced provider pool when no explicit model is set. */
const FAST_OR_BALANCED_ROLES: ReadonlySet<SwarmCanonicalRole> = new Set([
  "researcher",
  "explorer",
  "reader",
  "docs",
]);

/** Normalize an effort string or alias (`fast`, `balanced`, `deep`, `none`, etc.) to `SwarmEffortLevel`. */
export function normalizeSwarmEffort(raw: string | undefined): SwarmEffortLevel | undefined {
  if (typeof raw !== "string") return undefined;
  switch (raw.trim().toLowerCase()) {
    case "off":
    case "none":
      return "off";
    case "minimal":
      return "minimal";
    case "low":
    case "fast":
      return "low";
    case "medium":
    case "balanced":
    case "auto":
      return "medium";
    case "high":
    case "deep":
      return "high";
    case "xhigh":
    case "ultracode":
      return "xhigh";
    case "max":
      return "max";
    default:
      return undefined;
  }
}

/** Map a `SwarmEffortLevel` to the wire `reasoningEffort` value (`""` disables reasoning for `"off"`). */
export function swarmEffortToWireValue(effort: SwarmEffortLevel): string {
  return effort === "off" ? "" : effort;
}

/** Normalize a free-form role label into a canonical Swarm routing bucket. */
export function normalizeSwarmRole(raw: string | undefined): SwarmCanonicalRole {
  if (typeof raw !== "string") return "general";
  const normalized = raw.trim().toLowerCase().replace(/^@+/u, "");
  if (normalized.length === 0) return "general";

  const tokens = normalized.split(/[^a-z0-9]+/u).filter((token) => token.length > 0);
  const has = (candidates: readonly string[]): boolean =>
    candidates.some((candidate) => normalized === candidate || tokens.includes(candidate));

  if (has(["verifier", "verify", "validator", "checker", "tester", "test", "qa"]))
    return "verifier";
  if (has(["reviewer", "review", "critic", "auditor", "audit"])) return "reviewer";
  if (has(["coordinator", "manager", "lead", "orchestrator", "planner", "synthesizer"])) {
    return "coordinator";
  }
  if (has(["architect", "architecture", "designer", "design"])) return "architect";
  if (
    has([
      "implementer",
      "implement",
      "builder",
      "build",
      "coder",
      "code",
      "engineer",
      "developer",
      "dev",
      "fix",
      "fixer",
      "writer",
      "backend",
      "frontend",
      "package",
    ])
  ) {
    return "implementer";
  }
  if (has(["docs", "doc", "documentation", "summarizer", "summary", "scribe"])) return "docs";
  if (has(["reader", "read", "inspector", "inspect"])) return "reader";
  if (has(["explorer", "explore", "scout", "finder", "searcher", "search"])) return "explorer";
  if (has(["researcher", "research", "analyst", "investigator", "investigate"])) {
    return "researcher";
  }
  return "general";
}

/** Infer the underlying model family (e.g. `"anthropic"`, `"openai"`, `"google"`) for cross-family routing. */
export function inferProviderFamily(modelOrProviderId: string): string {
  const cleaned = modelOrProviderId.trim().toLowerCase();
  if (cleaned.length === 0) return "unknown";

  if (
    cleaned.includes("claude") ||
    cleaned.includes("anthropic") ||
    cleaned.includes("opus") ||
    cleaned.includes("sonnet") ||
    cleaned.includes("haiku")
  ) {
    return "anthropic";
  }
  if (
    cleaned.includes("openai") ||
    /(?:^|[:/._-])gpt(?:[-._]?\d|\b)/u.test(cleaned) ||
    /(?:^|[:/._-])o[134](?:[-._]|\b)/u.test(cleaned) ||
    cleaned.includes("codex") ||
    cleaned.includes("astra") ||
    cleaned.includes("gpt-6") ||
    cleaned.includes("sol") ||
    cleaned.includes("luna")
  ) {
    return "openai";
  }
  if (cleaned.includes("gemini") || cleaned.includes("google") || cleaned.includes("vertex")) {
    return "google";
  }
  if (cleaned.includes("deepseek")) return "deepseek";
  if (cleaned.includes("grok") || cleaned.includes("xai")) return "xai";
  if (cleaned.includes("llama") || cleaned.includes("meta")) return "meta";
  if (cleaned.includes("mistral") || cleaned.includes("mixtral") || cleaned.includes("codestral")) {
    return "mistral";
  }
  if (cleaned.includes("qwen")) return "qwen";

  const colonIdx = cleaned.indexOf(":");
  if (colonIdx > 0) {
    const prefix = cleaned.slice(0, colonIdx);
    if (
      prefix !== "openrouter" &&
      prefix !== "bedrock" &&
      prefix !== "gateway" &&
      prefix !== "omega"
    ) {
      return prefix;
    }
    const after = cleaned.slice(colonIdx + 1);
    const slashIdx = after.indexOf("/");
    if (slashIdx > 0) return after.slice(0, slashIdx);
  }
  return "unknown";
}

/** True when a model id represents a fast/lightweight tier model suitable for exploration/reading/docs. */
export function isFastTierModelId(modelOrProviderId: string): boolean {
  const cleaned = modelOrProviderId.trim().toLowerCase();
  return /(?:haiku|mini|flash|nano|lite|small|fast|instant|turbo|8b|7b|3b|spark)/u.test(cleaned);
}

function readOverrideEntry(
  overrides: Readonly<Record<string, SwarmMemberRouteOverride>> | undefined,
  key: string | undefined,
): SwarmMemberRouteOverride | undefined {
  if (overrides === undefined || key === undefined) return undefined;
  const trimmed = key.trim();
  if (trimmed.length === 0) return undefined;
  const direct = ownField(overrides, trimmed);
  if (direct !== undefined) return direct;
  const lowered = trimmed.toLowerCase();
  if (lowered !== trimmed) {
    const lowerDirect = ownField(overrides, lowered);
    if (lowerDirect !== undefined) return lowerDirect;
  }
  const withoutAt = lowered.replace(/^@+/u, "");
  if (withoutAt !== lowered) {
    const stripped = ownField(overrides, withoutAt);
    if (stripped !== undefined) return stripped;
  }
  const withAt = `@${withoutAt}`;
  if (withAt !== lowered) {
    const atEntry = ownField(overrides, withAt);
    if (atEntry !== undefined) return atEntry;
  }
  return undefined;
}

function candidateFamily(candidate: SwarmProviderCandidate): string {
  const declared = ownField(candidate, "family");
  if (typeof declared === "string" && declared.trim().length > 0) {
    return declared.trim().toLowerCase();
  }
  const model = ownField(candidate, "model");
  if (typeof model === "string" && model.trim().length > 0) {
    const fromModel = inferProviderFamily(model);
    if (fromModel !== "unknown") return fromModel;
  }
  return inferProviderFamily(candidate.id);
}

const SYNTHETIC_TEST_PROVIDER_RE = /^(?:echo|mock|stub|fake|fixture)(?:[:/_-]|$)/iu;

function isSyntheticTestProviderId(id: string): boolean {
  return SYNTHETIC_TEST_PROVIDER_RE.test(id.trim());
}

function selectFastPoolModel(
  candidates: readonly SwarmProviderCandidate[] | undefined,
  baseModel: string,
): string | undefined {
  if (candidates === undefined || candidates.length === 0) return undefined;
  const eligible = candidates.filter(
    (candidate) =>
      ownField(candidate, "available") !== false && !isSyntheticTestProviderId(candidate.id),
  );
  const explicitFast = eligible.find((candidate) => ownField(candidate, "tier") === "fast");
  if (explicitFast !== undefined && explicitFast.id !== baseModel) return explicitFast.id;
  const inferredFast = eligible.find((candidate) => {
    const target = ownField(candidate, "model") ?? candidate.id;
    return isFastTierModelId(target) && candidate.id !== baseModel;
  });
  if (inferredFast !== undefined) return inferredFast.id;
  const balanced = eligible.find((candidate) => ownField(candidate, "tier") === "balanced");
  if (balanced !== undefined && balanced.id !== baseModel && !isFastTierModelId(baseModel)) {
    return balanced.id;
  }
  return undefined;
}

function selectCrossFamilyVerifierModel(
  candidates: readonly SwarmProviderCandidate[] | undefined,
  referenceModel: string,
): string | undefined {
  if (candidates === undefined || candidates.length === 0) return undefined;
  const refFamily = inferProviderFamily(referenceModel);
  const eligible = candidates.filter((candidate) => {
    if (ownField(candidate, "available") === false) return false;
    if (isSyntheticTestProviderId(candidate.id)) return false;
    if (candidate.id === referenceModel) return false;
    const fam = candidateFamily(candidate);
    if (refFamily !== "unknown" && fam !== "unknown") return fam !== refFamily;
    return candidate.id.trim().toLowerCase() !== referenceModel.trim().toLowerCase();
  });
  if (eligible.length === 0) return undefined;
  const flagship = eligible.find((candidate) => ownField(candidate, "tier") === "flagship");
  if (flagship !== undefined) return flagship.id;
  const nonFast = eligible.find(
    (candidate) =>
      ownField(candidate, "tier") !== "fast" &&
      !isFastTierModelId(ownField(candidate, "model") ?? candidate.id),
  );
  return (nonFast ?? eligible[0])?.id;
}

/**
 * Resolve a Swarm worker's effective `model` and `effort` using role-aware engineering defaults:
 * - Explicit worker `model`/`effort` wins first.
 * - Operator overrides (`/swarm model`, `/swarm effort`) by worker id -> role -> `"all"` win next.
 * - `coordinator` / `architect` / `implementer` / `reviewer` / `verifier` default to `"high"` (never silently `"max"`).
 * - `researcher` defaults to `"medium"`; `explorer` / `reader` / `docs` default to `"low"` and prefer fast-tier models when configured.
 * - `verifier` / `reviewer` optionally select a cross-family provider from `availableProviders` (graceful fallback to `baseModel`).
 */
export function resolveSwarmMemberRoute(spec: SwarmMemberRouteSpec): ResolvedSwarmMemberRoute {
  const rawRoleValue = ownField(spec, "role");
  const rawRole = (typeof rawRoleValue === "string" ? rawRoleValue : "").trim() || "general";
  const role = normalizeSwarmRole(rawRole);
  const baseModel = spec.baseModel.trim() || "echo";

  const rawExplicitModel = ownField(spec, "model");
  const explicitModel =
    typeof rawExplicitModel === "string" && rawExplicitModel.trim().length > 0
      ? rawExplicitModel.trim()
      : undefined;
  const rawExplicitEffort = ownField(spec, "effort");
  const explicitEffort = normalizeSwarmEffort(
    typeof rawExplicitEffort === "string" ? rawExplicitEffort : undefined,
  );

  const overrides = ownField(spec, "overrides");
  const memberId = ownField(spec, "memberId");
  const availableProviders = ownField(spec, "availableProviders");
  const crossFamilyVerifier = ownField(spec, "crossFamilyVerifier");
  const implementerModel = ownField(spec, "implementerModel");
  const baseEffort = ownField(spec, "baseEffort");

  const workerOverride = readOverrideEntry(
    overrides,
    typeof memberId === "string" ? memberId : undefined,
  );
  const rawRoleOverride = readOverrideEntry(overrides, rawRole);
  const canonicalRoleOverride =
    rawRole.toLowerCase() === role ? undefined : readOverrideEntry(overrides, role);
  const wildcardOverride = readOverrideEntry(overrides, "all") ?? readOverrideEntry(overrides, "*");

  const ownModelOf = (entry: SwarmMemberRouteOverride | undefined): string | undefined => {
    if (entry === undefined) return undefined;
    const val = ownField(entry, "model");
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
  };
  const ownEffortOf = (
    entry: SwarmMemberRouteOverride | undefined,
  ): SwarmEffortLevel | undefined => {
    if (entry === undefined) return undefined;
    const val = ownField(entry, "effort");
    return normalizeSwarmEffort(typeof val === "string" ? val : undefined);
  };

  const workerOverrideModel = ownModelOf(workerOverride);
  const roleOverrideModel =
    ownModelOf(rawRoleOverride) ??
    ownModelOf(canonicalRoleOverride) ??
    ownModelOf(wildcardOverride);

  let model = baseModel;
  let modelSource: SwarmModelSource = "base";
  let crossFamilySelected = false;

  if (explicitModel !== undefined) {
    model = explicitModel;
    modelSource = "explicit";
  } else if (workerOverrideModel !== undefined) {
    model = workerOverrideModel;
    modelSource = "worker-override";
  } else if (roleOverrideModel !== undefined) {
    model = roleOverrideModel;
    modelSource = "role-override";
  } else if ((role === "verifier" || role === "reviewer") && crossFamilyVerifier !== false) {
    const referenceModel = typeof implementerModel === "string" ? implementerModel : baseModel;
    const cross = selectCrossFamilyVerifierModel(availableProviders, referenceModel);
    if (cross !== undefined) {
      model = cross;
      modelSource = "cross-family-verifier";
      crossFamilySelected = true;
    }
  } else if (FAST_OR_BALANCED_ROLES.has(role)) {
    const fast = selectFastPoolModel(availableProviders, baseModel);
    if (fast !== undefined) {
      model = fast;
      modelSource = "fast-tier-pool";
    }
  }

  const workerOverrideEffort = ownEffortOf(workerOverride);
  const roleOverrideEffort =
    ownEffortOf(rawRoleOverride) ??
    ownEffortOf(canonicalRoleOverride) ??
    ownEffortOf(wildcardOverride);

  let effort: SwarmEffortLevel;
  let effortSource: SwarmEffortSource;

  if (explicitEffort !== undefined) {
    effort = explicitEffort;
    effortSource = "explicit";
  } else if (workerOverrideEffort !== undefined) {
    effort = workerOverrideEffort;
    effortSource = "worker-override";
  } else if (roleOverrideEffort !== undefined) {
    effort = roleOverrideEffort;
    effortSource = "role-override";
  } else if (DEEP_ROLES.has(role)) {
    effort = "high";
    effortSource = "role-default";
  } else if (FAST_ROLES.has(role)) {
    effort = "low";
    effortSource = "role-default";
  } else if (role === "researcher") {
    effort = "medium";
    effortSource = "role-default";
  } else {
    const baseNormalized = normalizeSwarmEffort(
      typeof baseEffort === "string" ? baseEffort : undefined,
    );
    // Never silently inherit `max` onto unpinned general workers; cap implicit inheritance at `high`.
    if (baseNormalized === "max") {
      effort = "high";
      effortSource = "role-default";
    } else if (baseNormalized !== undefined) {
      effort = baseNormalized;
      effortSource = "base";
    } else {
      effort = "medium";
      effortSource = "role-default";
    }
  }

  const tier: SwarmEffortTier =
    effort === "high" || effort === "xhigh" || effort === "max"
      ? "deep"
      : effort === "low" || effort === "minimal" || effort === "off"
        ? "fast"
        : "balanced";

  return {
    role,
    rawRole,
    model,
    effort,
    tier,
    modelSource,
    effortSource,
    crossFamilySelected,
    ...(effort === "max" ? { warning: SWARM_MAX_EFFORT_WARNING } : {}),
  };
}

/** Plan resolved model & effort routes for an entire roster, wiring the implementer model into verifier cross-family selection. */
export function planSwarmRosterRoutes(
  roles: readonly string[],
  options: {
    readonly baseModel: string;
    readonly baseEffort?: string;
    readonly overrides?: Readonly<Record<string, SwarmMemberRouteOverride>>;
    readonly availableProviders?: readonly SwarmProviderCandidate[];
    readonly crossFamilyVerifier?: boolean;
  },
): readonly (ResolvedSwarmMemberRoute & { readonly roleName: string })[] {
  let implementerModel: string | undefined;
  const firstPass = roles.map((roleName) => {
    const route = resolveSwarmMemberRoute({
      role: roleName,
      baseModel: options.baseModel,
      ...(options.baseEffort !== undefined ? { baseEffort: options.baseEffort } : {}),
      ...(options.overrides !== undefined ? { overrides: options.overrides } : {}),
      ...(options.availableProviders !== undefined
        ? { availableProviders: options.availableProviders }
        : {}),
      ...(options.crossFamilyVerifier !== undefined
        ? { crossFamilyVerifier: options.crossFamilyVerifier }
        : {}),
    });
    if (route.role === "implementer" && implementerModel === undefined) {
      implementerModel = route.model;
    }
    return { roleName, route };
  });

  if (implementerModel === undefined || implementerModel === options.baseModel) {
    return firstPass.map(({ roleName, route }) => ({ ...route, roleName }));
  }

  const pinnedImplementerModel: string = implementerModel;
  return firstPass.map(({ roleName, route }) => {
    if (route.role !== "verifier" && route.role !== "reviewer") {
      return { ...route, roleName };
    }
    const rerouted = resolveSwarmMemberRoute({
      role: roleName,
      baseModel: options.baseModel,
      implementerModel: pinnedImplementerModel,
      ...(options.baseEffort !== undefined ? { baseEffort: options.baseEffort } : {}),
      ...(options.overrides !== undefined ? { overrides: options.overrides } : {}),
      ...(options.availableProviders !== undefined
        ? { availableProviders: options.availableProviders }
        : {}),
      ...(options.crossFamilyVerifier !== undefined
        ? { crossFamilyVerifier: options.crossFamilyVerifier }
        : {}),
    });
    return { ...rerouted, roleName };
  });
}

// ---------------------------------------------------------------------------
// 2. Coordinator-First Off-Main-Thread Policy (TUI + @ohm Console 1:1 Parity)
// ---------------------------------------------------------------------------

/** Swarm coordination execution posture. */
export type SwarmExecutionMode = "off" | "auto" | "coordinator";

/** Shared headless policy controlling main-thread Coordinator behavior when Swarm Mode is ON. */
export interface SwarmCoordinatorPolicy {
  /** True when Swarm Mode is active and main-thread Coordinator-First execution is enforced. */
  readonly enabled: boolean;
  /** Execution mode: `"coordinator"` when enabled, `"off"` when disabled, `"auto"` when advisory. */
  readonly mode: SwarmExecutionMode;
  /** Tools permitted directly on the main thread while Coordinator-First execution is active. */
  readonly allowedMainThreadTools: readonly string[];
  /** Heavy execution tools that MUST run on parallel workers off the main thread. */
  readonly workerOnlyTools: readonly string[];
  /** Default worker concurrency width. */
  readonly defaultConcurrency: number;
  /** Max recursive sub-agent nesting depth (e.g. `2` => `depth 0 -> 1 -> 2`). */
  readonly maxNestingDepth: number;
  /** Enable cross-family verification when multiple providers are configured. */
  readonly crossFamilyVerification: boolean;
}

/** Coordination, messaging, status, and memory tools that stay on the main thread in Coordinator Mode. */
export const COORDINATOR_ORCHESTRATION_TOOLS: readonly string[] = Object.freeze([
  "delegate_to_society",
  "steer_swarm",
  "add_swarm_agents",
  "society_status",
  "plan_task_tree",
  "run_task_tree",
  "run_task_tree_society",
  "start_background_task",
  "background_task_status",
  "wait_background_task",
  "stop_background_task",
  "wide_research",
  "send_message",
  "read_messages",
  "post_finding",
  "read_findings",
  "ask_member",
  "remember",
  "recall",
  "tool_search",
]);

/** Optional lightweight read-only directory probes permitted if a surface explicitly enables them. */
export const COORDINATOR_LIGHTWEIGHT_INSPECT_TOOLS: readonly string[] = Object.freeze([
  "file_list",
  "find_files",
]);

/** Heavy execution tools that belong on off-main-thread workers when Swarm Mode is ON. */
export const WORKER_HEAVY_EXECUTION_TOOLS: readonly string[] = Object.freeze([
  "file_write",
  "edit_file",
  "file_delete",
  "file_move",
  "apply_patch",
  "shell",
  "terminal_exec",
  "bash",
  "file_read",
  "file_search",
  "grep",
  "web_search",
  "web_fetch",
  "fetch_url",
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_snapshot",
]);

const SWARM_DELEGATION_ANCHOR_TOOLS: ReadonlySet<string> = new Set([
  "delegate_to_society",
  "run_task_tree_society",
  "start_background_task",
  "wide_research",
]);

/** Create a canonical `SwarmCoordinatorPolicy` with safe defaults. */
export function createSwarmCoordinatorPolicy(
  options: Partial<SwarmCoordinatorPolicy> = {},
): SwarmCoordinatorPolicy {
  const enabled = options.enabled === true;
  const mode: SwarmExecutionMode = options.mode ?? (enabled ? "coordinator" : "off");
  const defaultConcurrency =
    typeof options.defaultConcurrency === "number" &&
    Number.isFinite(options.defaultConcurrency) &&
    options.defaultConcurrency >= 1
      ? Math.floor(options.defaultConcurrency)
      : 4;
  const maxNestingDepth =
    typeof options.maxNestingDepth === "number" &&
    Number.isFinite(options.maxNestingDepth) &&
    options.maxNestingDepth >= 0
      ? Math.floor(options.maxNestingDepth)
      : 2;
  return {
    enabled,
    mode,
    allowedMainThreadTools: options.allowedMainThreadTools
      ? [...options.allowedMainThreadTools]
      : [...COORDINATOR_ORCHESTRATION_TOOLS],
    workerOnlyTools: options.workerOnlyTools
      ? [...options.workerOnlyTools]
      : [...WORKER_HEAVY_EXECUTION_TOOLS],
    defaultConcurrency,
    maxNestingDepth,
    crossFamilyVerification: options.crossFamilyVerification !== false,
  };
}

/**
 * Filter a tool list for the main thread according to `SwarmCoordinatorPolicy`.
 *
 * - When `policy.enabled` is `false`, returns all tools untouched.
 * - When `policy.enabled` is `true`, keeps ONLY coordinator/orchestration/board/status tools so the
 *   main thread stays fast, non-blocking, and delegates coding/shell/research/verification to workers.
 * - Safety valve: if the provided tool list contains NO delegation anchor tool at all, returns all
 *   tools unchanged so the caller cannot deadlock.
 */
export function coordinatorAllowedTools<T extends { readonly name: string }>(
  tools: readonly T[],
  policy: SwarmCoordinatorPolicy,
  options?: { readonly includeLightweightInspect?: boolean },
): T[] {
  if (!policy.enabled || policy.mode === "off") {
    return [...tools];
  }
  const hasDelegationAnchor = tools.some((tool) => SWARM_DELEGATION_ANCHOR_TOOLS.has(tool.name));
  if (!hasDelegationAnchor) {
    return [...tools];
  }
  const allowed = new Set<string>(policy.allowedMainThreadTools);
  if (options?.includeLightweightInspect === true) {
    for (const name of COORDINATOR_LIGHTWEIGHT_INSPECT_TOOLS) allowed.add(name);
  }
  const workerOnly = new Set<string>(policy.workerOnlyTools);
  return tools.filter((tool) => allowed.has(tool.name) && !workerOnly.has(tool.name));
}

/** Decision returned by `shouldDelegateOnMainThread` for a user prompt. */
export interface SwarmDelegationAssessment {
  readonly shouldDelegate: boolean;
  readonly inlineAllowed: boolean;
  readonly reason: string;
  readonly suggestedRoles: readonly SwarmCanonicalRole[];
  readonly suggestedRoutes: readonly ResolvedSwarmMemberRoute[];
}

const TRIVIAL_MAIN_THREAD_PROMPT =
  /^\s*(?:hi|hello|hey|yo|sup|thanks|thank you|thx|ok|okay|cool|got it|ping|status|help|\/[a-z0-9_-]+(?:\s+.*)?|what(?:'s|\s+is)\s+(?:my|the)\s+(?:current\s+)?(?:model|effort|status|version)\??)\s*[.!?]*\s*$/iu;

const CODE_MUTATION_SIGNAL =
  /\b(?:implement|build|create|write|edit|fix|refactor|patch|migrate|add\s+(?:a|an|the)?\s*(?:feature|endpoint|component|test|module|support)|update|overhaul|wire|redesign|upgrade)\b/iu;

const VERIFY_TEST_SIGNAL =
  /\b(?:verify|test|tests|typecheck|lint|build|audit|review|benchmark|check|prove|regression)\b/iu;

const RESEARCH_EXPLORE_SIGNAL =
  /\b(?:research|investigate|explore|inspect|search|find|scan|read|compare|analyze|analyse|summarize|summarise|explain\s+how|trace|debug|diagnose|profile)\b/iu;

const DOCS_SIGNAL = /\b(?:docs?|documentation|readme|guide|changelog|reference)\b/iu;

/**
 * Determine whether the main thread MUST delegate a user prompt off-main-thread to Swarm workers.
 *
 * When Swarm Mode (`policy.enabled`) is ON, every non-trivial investigation, code edit, build, test,
 * or verification request returns `shouldDelegate: true, inlineAllowed: false` with role-routed
 * worker recommendations.
 */
export function shouldDelegateOnMainThread(input: {
  readonly prompt: string;
  readonly policy: SwarmCoordinatorPolicy;
  readonly baseModel?: string;
  readonly baseEffort?: string;
  readonly availableProviders?: readonly SwarmProviderCandidate[];
  readonly overrides?: Readonly<Record<string, SwarmMemberRouteOverride>>;
}): SwarmDelegationAssessment {
  if (!input.policy.enabled || input.policy.mode === "off") {
    return {
      shouldDelegate: false,
      inlineAllowed: true,
      reason: "swarm-mode-off",
      suggestedRoles: [],
      suggestedRoutes: [],
    };
  }

  const trimmed = input.prompt.trim();
  if (trimmed.length === 0 || TRIVIAL_MAIN_THREAD_PROMPT.test(trimmed)) {
    return {
      shouldDelegate: false,
      inlineAllowed: true,
      reason: "trivial-meta-or-greeting",
      suggestedRoles: [],
      suggestedRoutes: [],
    };
  }

  const roles: SwarmCanonicalRole[] = [];
  const wantsCode = CODE_MUTATION_SIGNAL.test(trimmed);
  const wantsVerify = VERIFY_TEST_SIGNAL.test(trimmed);
  const wantsResearch = RESEARCH_EXPLORE_SIGNAL.test(trimmed);
  const wantsDocs = DOCS_SIGNAL.test(trimmed);

  if (wantsResearch || (!wantsCode && !wantsVerify && !wantsDocs)) {
    roles.push("explorer");
    roles.push("researcher");
  }
  if (wantsCode) {
    if (!roles.includes("explorer")) roles.push("explorer");
    roles.push("implementer");
    roles.push("verifier");
  } else if (wantsVerify) {
    roles.push("verifier");
    if (!roles.includes("reviewer")) roles.push("reviewer");
  }
  if (wantsDocs) {
    roles.push("docs");
  }
  if (roles.length < 2) {
    roles.push(wantsCode ? "verifier" : "reviewer");
  }

  const baseModel = input.baseModel ?? "active-model";
  const routes = planSwarmRosterRoutes(roles, {
    baseModel,
    ...(input.baseEffort !== undefined ? { baseEffort: input.baseEffort } : {}),
    ...(input.overrides !== undefined ? { overrides: input.overrides } : {}),
    ...(input.availableProviders !== undefined
      ? { availableProviders: input.availableProviders }
      : {}),
    crossFamilyVerifier: input.policy.crossFamilyVerification,
  });

  return {
    shouldDelegate: true,
    inlineAllowed: false,
    reason: "coordinator-first-off-main-thread",
    suggestedRoles: roles,
    suggestedRoutes: routes,
  };
}

/**
 * Build the shared Coordinator-First system directive injected on the main thread when Swarm Mode is ON.
 * Consumed identically by Omega CLI/TUI and `@ohm` Console.
 */
export function buildSwarmCoordinatorDirective(options: {
  readonly policy: SwarmCoordinatorPolicy;
  readonly baseModel?: string;
  readonly availableProviders?: readonly SwarmProviderCandidate[];
  readonly overrides?: Readonly<Record<string, SwarmMemberRouteOverride>>;
}): string {
  if (!options.policy.enabled || options.policy.mode === "off") {
    return "";
  }

  const lines: string[] = [
    "[SWARM COORDINATOR MODE ACTIVE — OFF-MAIN-THREAD EXECUTION]",
    "You are the Swarm Coordinator on the main thread. Keep the main thread fast, responsive, and non-blocking:",
    "1. NEVER run multi-step investigations, file reads/searches, file edits, builds, tests, or verifications inline on the main thread.",
    "2. Immediately split work into disjoint parallel slices and dispatch named workers via `delegate_to_society` (`children` with `id`, `role`, `goal`, optional `files`, `model`, `effort`).",
    "3. Use the shared SocietyBoard (`send_message`, `read_messages`, `post_finding`, `read_findings`) and `steer_swarm` / `add_swarm_agents` to coordinate workers and synthesize their verified results.",
    "4. Per-worker model & effort routing defaults (pass explicit `model` / `effort` per child to override):",
    '   - coordinator / architect / implementer / reviewer / verifier -> effort "high" (recommended default; NEVER silently "max"; opt into "max" only when explicitly justified).',
    '   - researcher -> effort "medium"; explorer / reader / docs -> effort "low" (fast-tier model automatically preferred when configured).',
  ];

  if (options.policy.crossFamilyVerification && (options.availableProviders?.length ?? 0) > 1) {
    lines.push(
      "   - Cross-family verification is enabled: verifier/reviewer workers automatically select a distinct configured model family from the implementer when available.",
    );
  }

  if (options.availableProviders !== undefined && options.availableProviders.length > 0) {
    const names = options.availableProviders
      .filter((provider) => ownField(provider, "available") !== false)
      .map((provider) => provider.id)
      .slice(0, 8);
    if (names.length > 0) {
      lines.push(`5. Configured worker model pool: ${names.join(", ")}.`);
    }
  }

  if (options.overrides !== undefined) {
    const entries = Object.keys(options.overrides)
      .map((key) => {
        const entry = ownField(options.overrides!, key);
        if (entry === undefined) return undefined;
        const parts = [
          entry.model !== undefined ? `model=${entry.model}` : undefined,
          entry.effort !== undefined ? `effort=${entry.effort}` : undefined,
        ].filter((part): part is string => part !== undefined);
        return parts.length > 0 ? `${key}(${parts.join(", ")})` : undefined;
      })
      .filter((item): item is string => item !== undefined);
    if (entries.length > 0) {
      lines.push(`6. Active operator route overrides: ${entries.join("; ")}.`);
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 3. Shared 1:1 `SwarmTreeNode` Schema & Incremental Tracker (TUI + @ohm)
// ---------------------------------------------------------------------------

/** Canonical node lifecycle status shared between TUI (`swarm-tree-board`) and `@ohm` Console. */
export type SwarmNodeStatus =
  "pending" | "queued" | "running" | "waiting" | "done" | "failed" | "stopped" | "timed_out";

/** 1:1 shared recursive Swarm tree node consumed by TUI (`swarm-tree-board`) and `@ohm` Console Swarm Fabric. */
export interface SwarmTreeNode {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly parentId: string | null;
  readonly depth: number;
  readonly status: SwarmNodeStatus;
  readonly model?: string;
  readonly effort?: SwarmEffortLevel;
  readonly currentAction?: string;
  readonly startedAt?: number;
  readonly elapsedMs?: number;
  readonly children: readonly SwarmTreeNode[];
}

/** Flat input record for constructing a recursive `SwarmTreeNode` hierarchy. */
export interface SwarmTreeNodeInput {
  readonly id: string;
  readonly name: string;
  readonly role?: string;
  readonly parentId?: string | null;
  readonly depth?: number;
  readonly status: SwarmNodeStatus;
  readonly model?: string;
  readonly effort?: SwarmEffortLevel;
  readonly currentAction?: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly elapsedMs?: number;
}

/** Bounded inter-agent board post record rendered in the docked Message Board. */
export interface SwarmBoardPostRecord {
  readonly seq: number;
  readonly kind: "message" | "finding" | "control";
  readonly from: string;
  readonly to: string;
  readonly text: string;
  readonly topic?: string;
  readonly findingId?: string;
  readonly at: number;
}

/** Full immutable snapshot of a live Swarm run (recursive tree + docked board posts). */
export interface SwarmTreeSnapshot {
  readonly runId: string;
  readonly roots: readonly SwarmTreeNode[];
  readonly totalNodes: number;
  readonly maxDepth: number;
  readonly boardPosts: readonly SwarmBoardPostRecord[];
  readonly updatedAt: number;
}

/** Build a cycle-safe recursive `SwarmTreeNode[]` hierarchy from flat node records. */
export function buildSwarmTree(
  nodes: readonly SwarmTreeNodeInput[],
  nowMs: number = Date.now(),
): readonly SwarmTreeNode[] {
  const byId = new Map<string, SwarmTreeNodeInput>();
  const order: string[] = [];
  for (const node of nodes) {
    if (!byId.has(node.id)) order.push(node.id);
    byId.set(node.id, node);
  }

  const childIds = new Map<string, string[]>();
  const rootIds: string[] = [];
  for (const id of order) {
    const node = byId.get(id)!;
    const parentId = node.parentId ?? null;
    if (parentId !== null && parentId !== id && byId.has(parentId)) {
      let bucket = childIds.get(parentId);
      if (bucket === undefined) {
        bucket = [];
        childIds.set(parentId, bucket);
      }
      bucket.push(id);
    } else {
      rootIds.push(id);
    }
  }

  const materialize = (
    id: string,
    depth: number,
    ancestors: ReadonlySet<string>,
  ): SwarmTreeNode => {
    const raw = byId.get(id)!;
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(id);
    const kids = (childIds.get(id) ?? [])
      .filter((childId) => !nextAncestors.has(childId))
      .map((childId) => materialize(childId, depth + 1, nextAncestors));
    const computedElapsed =
      raw.elapsedMs !== undefined
        ? Math.max(0, raw.elapsedMs)
        : raw.startedAt !== undefined
          ? Math.max(0, (raw.endedAt ?? nowMs) - raw.startedAt)
          : undefined;
    const effectiveDepth =
      typeof raw.depth === "number" && Number.isFinite(raw.depth) && raw.depth >= depth
        ? Math.floor(raw.depth)
        : depth;
    return {
      id: raw.id,
      name: raw.name,
      role: raw.role ?? "general",
      parentId: raw.parentId ?? null,
      depth: effectiveDepth,
      status: raw.status,
      ...(raw.model !== undefined ? { model: raw.model } : {}),
      ...(raw.effort !== undefined ? { effort: raw.effort } : {}),
      ...(raw.currentAction !== undefined ? { currentAction: raw.currentAction } : {}),
      ...(raw.startedAt !== undefined ? { startedAt: raw.startedAt } : {}),
      ...(computedElapsed !== undefined ? { elapsedMs: computedElapsed } : {}),
      children: kids,
    };
  };

  return rootIds.map((id) => materialize(id, 0, new Set<string>()));
}

/** Flatten a recursive `SwarmTreeNode[]` hierarchy in DFS pre-order. */
export function flattenSwarmTree(roots: readonly SwarmTreeNode[]): readonly SwarmTreeNode[] {
  const out: SwarmTreeNode[] = [];
  const visit = (node: SwarmTreeNode): void => {
    out.push(node);
    for (const child of node.children) visit(child);
  };
  for (const root of roots) visit(root);
  return out;
}

/** Minimal stream event shape accepted by `SwarmTreeTracker.applyStreamEvent`. */
export interface SwarmTreeEventInput {
  readonly kind: string;
  readonly nodeId?: string;
  readonly timestamp?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Stateful, RAM-bounded tracker that folds live Swarm stream & board events into `SwarmTreeSnapshot`. */
export interface SwarmTreeTracker {
  upsertNode(node: SwarmTreeNodeInput): void;
  recordBoardPost(post: Omit<SwarmBoardPostRecord, "seq">): SwarmBoardPostRecord;
  applyStreamEvent(event: SwarmTreeEventInput): void;
  snapshot(nowMs?: number): SwarmTreeSnapshot;
}

const DEFAULT_MAX_BOARD_POSTS = 200;
const DEFAULT_MAX_TREE_NODES = 200;
const TERMINAL_TREE_NODE_STATUSES: ReadonlySet<SwarmNodeStatus> = new Set([
  "done",
  "failed",
  "stopped",
  "timed_out",
]);

function metaText(
  metadata: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | undefined {
  if (metadata === undefined) return undefined;
  const val = ownField(metadata, key);
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function metaNumber(
  metadata: Readonly<Record<string, unknown>> | undefined,
  key: string,
): number | undefined {
  if (metadata === undefined) return undefined;
  const val = ownField(metadata, key);
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

/** Create a live `SwarmTreeTracker` with bounded board post retention (default 200 posts). */
export function createSwarmTreeTracker(
  runId: string,
  options?: { readonly maxBoardPosts?: number; readonly now?: () => number },
): SwarmTreeTracker {
  const maxBoardPosts =
    options?.maxBoardPosts !== undefined &&
    Number.isFinite(options.maxBoardPosts) &&
    options.maxBoardPosts >= 1
      ? Math.floor(options.maxBoardPosts)
      : DEFAULT_MAX_BOARD_POSTS;
  const now = options?.now ?? (() => Date.now());
  const nodes = new Map<string, SwarmTreeNodeInput>();
  const boardPosts: SwarmBoardPostRecord[] = [];
  let boardSeq = 0;

  const pruneNodesIfNeeded = (): void => {
    while (nodes.size > DEFAULT_MAX_TREE_NODES) {
      const parentIds = new Set<string>();
      for (const node of nodes.values()) {
        if (node.parentId !== undefined && node.parentId !== null && nodes.has(node.parentId)) {
          parentIds.add(node.parentId);
        }
      }
      const isRoot = (node: SwarmTreeNodeInput): boolean =>
        node.parentId === undefined || node.parentId === null || !nodes.has(node.parentId);
      let evictKey: string | undefined;
      // 1. Prefer oldest completed/terminal leaf node (never evict roots or parents of live children).
      for (const [id, node] of nodes) {
        if (TERMINAL_TREE_NODE_STATUSES.has(node.status) && !isRoot(node) && !parentIds.has(id)) {
          evictKey = id;
          break;
        }
      }
      // 2. Next prefer oldest terminal non-root node.
      if (evictKey === undefined) {
        for (const [id, node] of nodes) {
          if (TERMINAL_TREE_NODE_STATUSES.has(node.status) && !isRoot(node)) {
            evictKey = id;
            break;
          }
        }
      }
      // 3. Next prefer oldest terminal node even if root (only when it has no live children).
      if (evictKey === undefined) {
        for (const [id, node] of nodes) {
          if (TERMINAL_TREE_NODE_STATUSES.has(node.status) && !parentIds.has(id)) {
            evictKey = id;
            break;
          }
        }
      }
      // 4. Next prefer oldest waiting/queued/non-running non-root leaf (keep actively running agents intact).
      if (evictKey === undefined) {
        for (const [id, node] of nodes) {
          if (node.status !== "running" && !isRoot(node) && !parentIds.has(id)) {
            evictKey = id;
            break;
          }
        }
      }
      // 5. Next prefer oldest waiting/queued/non-running non-root node.
      if (evictKey === undefined) {
        for (const [id, node] of nodes) {
          if (node.status !== "running" && !isRoot(node)) {
            evictKey = id;
            break;
          }
        }
      }
      // 6. If only running nodes remain, evict oldest running non-root leaf so the root coordinator & tree stay intact.
      if (evictKey === undefined) {
        for (const [id, node] of nodes) {
          if (!isRoot(node) && !parentIds.has(id)) {
            evictKey = id;
            break;
          }
        }
      }
      // 5. Last resort: oldest non-root, or oldest leaf root (never the primary lead coordinator).
      if (evictKey === undefined) {
        for (const [id, node] of nodes) {
          if (!isRoot(node)) {
            evictKey = id;
            break;
          }
        }
      }
      if (evictKey === undefined) {
        let skippedFirst = false;
        for (const [id] of nodes) {
          if (!skippedFirst) {
            skippedFirst = true;
            continue;
          }
          if (!parentIds.has(id)) {
            evictKey = id;
            break;
          }
        }
      }
      if (evictKey === undefined) break;
      nodes.delete(evictKey);
    }
  };

  const upsertNode = (next: SwarmTreeNodeInput): void => {
    const prev = nodes.get(next.id);
    if (prev === undefined) {
      nodes.set(next.id, { ...next });
      pruneNodesIfNeeded();
      return;
    }
    nodes.set(next.id, {
      ...prev,
      ...next,
      name: next.name || prev.name,
      role: next.role ?? prev.role ?? "general",
      parentId: next.parentId !== undefined ? next.parentId : (prev.parentId ?? null),
      ...(next.depth !== undefined
        ? { depth: next.depth }
        : prev.depth !== undefined
          ? { depth: prev.depth }
          : {}),
      ...(next.model !== undefined
        ? { model: next.model }
        : prev.model !== undefined
          ? { model: prev.model }
          : {}),
      ...(next.effort !== undefined
        ? { effort: next.effort }
        : prev.effort !== undefined
          ? { effort: prev.effort }
          : {}),
      ...(next.currentAction !== undefined
        ? { currentAction: next.currentAction }
        : prev.currentAction !== undefined
          ? { currentAction: prev.currentAction }
          : {}),
      ...(next.startedAt !== undefined
        ? { startedAt: next.startedAt }
        : prev.startedAt !== undefined
          ? { startedAt: prev.startedAt }
          : {}),
      ...(next.endedAt !== undefined
        ? { endedAt: next.endedAt }
        : prev.endedAt !== undefined
          ? { endedAt: prev.endedAt }
          : {}),
    });
  };

  const recordBoardPost = (post: Omit<SwarmBoardPostRecord, "seq">): SwarmBoardPostRecord => {
    boardSeq += 1;
    const record: SwarmBoardPostRecord = { ...post, seq: boardSeq };
    boardPosts.push(record);
    if (boardPosts.length > maxBoardPosts) {
      boardPosts.splice(0, boardPosts.length - maxBoardPosts);
    }
    return record;
  };

  const applyStreamEvent = (event: SwarmTreeEventInput): void => {
    const md = event.metadata;
    const parsedTs = event.timestamp !== undefined ? Date.parse(event.timestamp) : Number.NaN;
    const at = Number.isFinite(parsedTs) ? parsedTs : (metaNumber(md, "at") ?? now());
    const model = metaText(md, "model");
    const effort = normalizeSwarmEffort(metaText(md, "effort"));
    const depth = metaNumber(md, "depth");
    const parentId = metaText(md, "parentId");

    switch (event.kind) {
      case "agent.society.expanded": {
        const id = event.nodeId ?? metaText(md, "nodeId");
        if (id === undefined) return;
        const goal = metaText(md, "goal") ?? id;
        upsertNode({
          id,
          name: goal.slice(0, 80),
          role: metaText(md, "role") ?? "coordinator",
          parentId: parentId ?? null,
          ...(depth !== undefined ? { depth } : {}),
          status: "running",
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          startedAt: at,
        });
        return;
      }
      case "agent.task.delegated": {
        const memberId = metaText(md, "memberId");
        const subtaskId = metaText(md, "subtaskId");
        const id = subtaskId ?? memberId;
        if (id === undefined) return;
        const effectiveParent = parentId ?? event.nodeId ?? null;
        const role = metaText(md, "role") ?? "general";
        const objective = metaText(md, "objective");
        upsertNode({
          id,
          name: memberId ?? id,
          role,
          parentId: effectiveParent === id ? null : effectiveParent,
          ...(depth !== undefined ? { depth } : {}),
          status: "running",
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(objective !== undefined ? { currentAction: objective.slice(0, 120) } : {}),
          startedAt: at,
        });
        return;
      }
      case "agent.task.progress": {
        const id = metaText(md, "subtaskId") ?? metaText(md, "memberId");
        if (id === undefined) return;
        const text = metaText(md, "text") ?? metaText(md, "detail");
        upsertNode({
          id,
          name: metaText(md, "memberId") ?? id,
          status: "running",
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(text !== undefined ? { currentAction: text.slice(0, 120) } : {}),
        });
        return;
      }
      case "agent.task.completed": {
        const id = metaText(md, "subtaskId") ?? metaText(md, "memberId");
        if (id === undefined) return;
        const ok = md !== undefined && ownField(md, "ok") === true;
        const summary = metaText(md, "summary");
        const status: SwarmNodeStatus = ok
          ? "done"
          : summary !== undefined && /timed?\s*out/iu.test(summary)
            ? "timed_out"
            : summary !== undefined && /cancel|stop/iu.test(summary)
              ? "stopped"
              : "failed";
        upsertNode({
          id,
          name: metaText(md, "memberId") ?? id,
          status,
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(summary !== undefined ? { currentAction: summary.slice(0, 120) } : {}),
          endedAt: at,
        });
        return;
      }
      case "board.message":
      case "board.finding":
      case "agent.mesh.message": {
        const from = metaText(md, "from") ?? "agent";
        const to = metaText(md, "to") ?? (event.kind === "board.finding" ? "board" : "all");
        const text = metaText(md, "text") ?? metaText(md, "content");
        if (text === undefined) return;
        const topic = metaText(md, "topic");
        const findingId = metaText(md, "findingId");
        recordBoardPost({
          kind: event.kind === "board.finding" ? "finding" : "message",
          from,
          to,
          text,
          ...(topic !== undefined ? { topic } : {}),
          ...(findingId !== undefined ? { findingId } : {}),
          at,
        });
        return;
      }
      case "agent.control": {
        const action = metaText(md, "action");
        const actor = metaText(md, "actor") ?? "user";
        const target = metaText(md, "subtaskId") ?? metaText(md, "memberId") ?? "swarm";
        const note = metaText(md, "note") ?? metaText(md, "reason");
        if (action !== undefined) {
          recordBoardPost({
            kind: "control",
            from: actor,
            to: target,
            text: note !== undefined ? `${action}: ${note}` : action,
            at,
          });
        }
        return;
      }
      default:
        return;
    }
  };

  const snapshot = (nowMs: number = now()): SwarmTreeSnapshot => {
    const roots = buildSwarmTree([...nodes.values()], nowMs);
    const flat = flattenSwarmTree(roots);
    let maxDepth = 0;
    for (const node of flat) {
      if (node.depth > maxDepth) maxDepth = node.depth;
    }
    return {
      runId,
      roots,
      totalNodes: flat.length,
      maxDepth,
      boardPosts: [...boardPosts],
      updatedAt: nowMs,
    };
  };

  return { upsertNode, recordBoardPost, applyStreamEvent, snapshot };
}

// ---------------------------------------------------------------------------
// 4. Shared `/swarm model` & `/swarm effort` Command Parser (CLI + @ohm)
// ---------------------------------------------------------------------------

/** Parsed `/swarm model` or `/swarm effort` route command. */
export type SwarmRouteCommand =
  | {
      readonly kind: "set-model";
      readonly target: string;
      readonly model: string;
      readonly effort?: SwarmEffortLevel;
    }
  | { readonly kind: "set-effort"; readonly target: string; readonly effort: SwarmEffortLevel }
  | { readonly kind: "show-routes" }
  | { readonly kind: "clear-route"; readonly target: string };

/** Help lines for per-worker model & effort routing commands. */
export const SWARM_ROUTE_COMMAND_HELP: string = [
  "/swarm model <worker|role> <model> [effort]   set model (and optional effort) for a worker or role",
  "/swarm effort <worker|role> <effort>          set reasoning effort (minimal|low|medium|high|xhigh|max|off)",
  "/swarm model reset <worker|role|all>          clear a custom worker/role route override",
  "/swarm routes                                 show active per-worker/per-role model & effort overrides",
].join("\n");

/**
 * Parse `/swarm model ...`, `/swarm effort ...`, or `/swarm routes` commands.
 * Returns `undefined` for non-matching lines or malformed arguments so callers can fall through or show help.
 */
export function parseSwarmRouteCommand(line: string): SwarmRouteCommand | undefined {
  const match = /^\/swarms?\s+(\S+)(?:\s+([\s\S]*))?$/iu.exec(line.trim());
  if (match === null) return undefined;
  const sub = (match[1] ?? "").toLowerCase();
  const rest = (match[2] ?? "").trim();
  const parts = rest.length === 0 ? [] : rest.split(/\s+/u);

  if (sub === "routes") {
    return parts.length === 0 ? { kind: "show-routes" } : undefined;
  }

  if (sub === "model") {
    if (parts.length === 0) return { kind: "show-routes" };
    const first = parts[0]!.toLowerCase();
    if (first === "reset" || first === "clear") {
      if (parts.length === 1) return { kind: "clear-route", target: "all" };
      const target = parts[1]?.replace(/^@+/u, "").trim();
      return target !== undefined && target.length > 0 && parts.length === 2
        ? { kind: "clear-route", target }
        : undefined;
    }
    if (parts.length < 2 || parts.length > 3) return undefined;
    const target = parts[0]!.replace(/^@+/u, "").trim();
    const model = parts[1]!.trim();
    if (target.length === 0 || model.length === 0) return undefined;
    if (parts.length === 3) {
      const effort = normalizeSwarmEffort(parts[2]);
      if (effort === undefined) return undefined;
      return { kind: "set-model", target, model, effort };
    }
    return { kind: "set-model", target, model };
  }

  if (sub === "effort") {
    if (parts.length === 0) return { kind: "show-routes" };
    const first = parts[0]!.toLowerCase();
    if (first === "reset" || first === "clear") {
      if (parts.length === 1) return { kind: "clear-route", target: "all" };
      const target = parts[1]?.replace(/^@+/u, "").trim();
      return target !== undefined && target.length > 0 && parts.length === 2
        ? { kind: "clear-route", target }
        : undefined;
    }
    if (parts.length !== 2) return undefined;
    const target = parts[0]!.replace(/^@+/u, "").trim();
    const effort = normalizeSwarmEffort(parts[1]);
    if (target.length === 0 || effort === undefined) return undefined;
    return { kind: "set-effort", target, effort };
  }

  return undefined;
}
