/**
 * `omega-build-loop/v0` — the BUILDING-PATH loop, composing the tool organs.
 *
 * ## Motivation
 *
 * A frontier agent has two paths to capability. The FIRST path is the running path: pick the right
 * tool and use it. The SECOND path — the one static frameworks lack — is the BUILDING path: when no
 * tool fits, the agent COMPOSES one from existing parts; when no parts cover the need, it INVENTS a
 * new tool; when a tool it relies on is underperforming, it IMPROVES that tool. Human tool-makers do
 * exactly this, and a long-running agent that can build, compose, invent, and improve its own tools
 * gets better over time rather than plateauing on a fixed toolset.
 *
 * This module is the single organ that orchestrates that building path. It does not introduce new
 * codegen, new governance, or new I/O — it COMPOSES the two existing tool organs:
 *
 * - `omega-tool-composition/v0` (`recommendToolOrComposition`) — picks the best existing single tool
 *   for the need, or composes a multi-step pipeline from parts. This is the "use" / "compose" branch.
 * - `omega-tool-forge/v0` (`proposeToolForGap`, `proposeToolImprovement`) — invents a NEW tool when
 *   the need is uncovered, or proposes an IMPROVEMENT for an underperforming tool. This is the
 *   "forge" / "improve" branch.
 *
 * The result is a single GOVERNED build decision (`use | compose | forge | improve`).
 *
 * ## The decision (in priority order)
 *
 * Given a `taskNeed` and the agent's `availableTools` (with their learned usage stats):
 *
 * 1. **improve** — the library has a single tool covering the need, but its learned success rate is
 *    at or below `improvementThreshold` (it is UNDERPERFORMING). The loop does NOT silently use a
 *    failing tool: it routes to `proposeToolImprovement`, returning an improvement proposal. A tool
 *    with no usage data yet is NOT treated as underperforming (we have no evidence against it).
 * 2. **use** — a single existing tool covers the need and is NOT underperforming. Use it directly.
 * 3. **compose** — no single tool covers the need, but a multi-step composition of existing tools
 *    does. Return the composite proposal.
 * 4. **forge** — neither a single tool nor a composition covers the need. There is a genuine
 *    capability GAP: route to `proposeToolForGap`, returning a synthesis proposal for a new tool.
 *
 * ## Governance invariants (fail-closed)
 *
 * - The loop NEVER applies or trusts anything. Every "build" outcome (`compose`, `forge`, `improve`)
 *   carries the underlying organ's proposal, which is ALWAYS `verified:false` / `trusted:false` /
 *   `applied:false`. The loop's own `BuildDecision` is a GOVERNED PROPOSAL — the caller must pass any
 *   embedded proposal through the sandbox + skill-artifact supply chain before use.
 * - The "use" outcome is the only one that references an already-trusted artifact (an existing tool);
 *   even then the loop only RECOMMENDS — it does not invoke the tool.
 * - Pure + deterministic: identical inputs → identical decisions. No `Math.random`, no `Date.now`,
 *   no I/O. The codegen / glue ports are INJECTED (default: the organs' deterministic stubs).
 * - Compose READ-ONLY: the loop reads the `ToolLibrary` and never mutates it. Learning updates
 *   (`learnToolUsage`) happen OUTSIDE this loop, before it is called.
 * - Default-OFF: nothing in the existing runtime constructs this module.
 *
 * ## Wiring
 *
 * ```ts
 * // The agent has a learned tool library (built + updated elsewhere via createToolLibrary/learnToolUsage):
 * const decision = runBuildLoop(taskNeed, library);
 * switch (decision.action) {
 *   case "use":     return invoke(decision.tool);                 // first path: run an existing tool
 *   case "compose": return supplyChain(decision.proposal);        // build: chain existing tools
 *   case "forge":   return supplyChain(decision.proposal);        // invent a new tool for the gap
 *   case "improve": return supplyChain(decision.proposal);        // improve an underperforming tool
 * }
 * ```
 */

import {
  composeTool,
  recommendToolOrComposition,
  type CompositeToolProposal,
  type CompositionTaskNeed,
  type ComposeToolOptions,
  type ComposableToolDescriptor,
  type ToolLibrary,
  type ToolLibraryEntry
} from "./tool-composition.js";
import {
  proposeToolForGap,
  proposeToolImprovement,
  type ProposeToolForGapOptions,
  type ProposeToolImprovementOptions,
  type ToolCapabilityGap,
  type ToolForgeCodegenPort,
  type ToolImprovementProposal,
  type ToolSynthesisProposal,
  type ToolUsageStats
} from "./tool-forge.js";
import type { JsonObject } from "./types.js";

export const OMEGA_BUILD_LOOP_PROTOCOL = "omega-build-loop/v0" as const;

/**
 * Default success-rate threshold below which (or at which) a covering tool is considered
 * UNDERPERFORMING and routed to an improvement proposal instead of being used. Mirrors
 * `proposeToolImprovement`'s default (0.85): a tool at or above this is well-performing.
 */
export const DEFAULT_IMPROVEMENT_THRESHOLD = 0.85;

/** The minimum number of observed invocations before a tool's success rate is trusted as evidence. */
export const DEFAULT_MIN_OBSERVED_INVOCATIONS = 1;

// ---------------------------------------------------------------------------
// Build decision (the governed proposal returned by the loop)
// ---------------------------------------------------------------------------

/** The four building-path actions. */
export type BuildAction = "use" | "compose" | "forge" | "improve";

/** Use an existing single tool directly — no building needed (the first path). */
export interface UseBuildDecision {
  readonly protocol: typeof OMEGA_BUILD_LOOP_PROTOCOL;
  readonly action: "use";
  /** The recommended existing tool to invoke. */
  readonly tool: ComposableToolDescriptor;
  /** The tool's learned success rate in [0, 1], or `null` if it has no usage data yet. */
  readonly successRate: number | null;
  /** Human-readable rationale for the decision (for audit). */
  readonly rationale: string;
}

/** Compose a multi-step pipeline from existing tools (build from parts). */
export interface ComposeBuildDecision {
  readonly protocol: typeof OMEGA_BUILD_LOOP_PROTOCOL;
  readonly action: "compose";
  /** The composite proposal (always `verified:false` / `trusted:false`). */
  readonly proposal: CompositeToolProposal;
  readonly rationale: string;
}

/** Invent a NEW tool for a genuine capability gap (no tool/composition covers the need). */
export interface ForgeBuildDecision {
  readonly protocol: typeof OMEGA_BUILD_LOOP_PROTOCOL;
  readonly action: "forge";
  /** The synthesis proposal (always `verified:false` / `applied:false`). */
  readonly proposal: ToolSynthesisProposal;
  /** The capability gap the loop derived and handed to the forge. */
  readonly gap: ToolCapabilityGap;
  readonly rationale: string;
}

/** Improve an underperforming tool that otherwise covers the need. */
export interface ImproveBuildDecision {
  readonly protocol: typeof OMEGA_BUILD_LOOP_PROTOCOL;
  readonly action: "improve";
  /** The improvement proposal (always `verified:false` / `applied:false`). */
  readonly proposal: ToolImprovementProposal;
  /** The tool being improved. */
  readonly tool: ComposableToolDescriptor;
  /** The observed success rate that triggered the improvement. */
  readonly observedSuccessRate: number;
  readonly rationale: string;
}

/**
 * A governed build decision. One of four actions. The `compose` / `forge` / `improve` variants carry
 * an underlying proposal that is never trusted on its own (`verified:false`); the caller must pass it
 * through the supply chain before use. The `use` variant references an already-trusted existing tool.
 */
export type BuildDecision =
  | UseBuildDecision
  | ComposeBuildDecision
  | ForgeBuildDecision
  | ImproveBuildDecision;

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface RunBuildLoopOptions {
  /**
   * Success rate at or below which a covering single tool is considered underperforming and routed
   * to `improve` instead of `use`. Default: `DEFAULT_IMPROVEMENT_THRESHOLD` (0.85).
   */
  readonly improvementThreshold?: number;
  /**
   * Minimum observed invocations before a tool's success rate is treated as evidence of
   * underperformance. A tool with fewer observations than this is never routed to `improve` (we lack
   * evidence). Default: `DEFAULT_MIN_OBSERVED_INVOCATIONS` (1).
   */
  readonly minObservedInvocations?: number;
  /**
   * The code generator the tool forge uses to write new tools and improve existing ones. Default: the
   * tool forge's deterministic stub. Pass a real model-backed generator for production use.
   */
  readonly codegenPort?: ToolForgeCodegenPort;
  /**
   * Options forwarded to `composeTool` (glue-code port, compose metadata). The glue port defaults to
   * the tool composer's deterministic stub.
   */
  readonly composeOptions?: ComposeToolOptions;
  /**
   * Optional reason text describing WHY no tool covers the need, forwarded into the forged gap's
   * `reason` field. Default: a deterministic message derived from the task need.
   */
  readonly gapReason?: string;
  /** Optional structured metadata attached to every embedded proposal. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// runBuildLoop — the building-path orchestrator
// ---------------------------------------------------------------------------

/**
 * Decide how to get a tool for a task: use one, improve one, compose several, or forge a new one.
 *
 * - **improve** when the library has a single covering tool whose learned success rate is at or below
 *   `improvementThreshold` (and it has enough observations to count as evidence).
 * - **use** when a single existing tool covers the need and is not underperforming.
 * - **compose** when no single tool covers the need but a chain of existing tools does.
 * - **forge** when neither a single tool nor a composition covers the need (a genuine gap).
 *
 * It only reads the library, and gives the same decision for the same inputs. Every outcome other
 * than `use` carries a proposal marked `verified: false`; nothing is applied.
 *
 * @param taskNeed - The capability the task requires (description + ordered capability tags).
 * @param availableTools - The agent's learned tool library (built/updated outside this loop).
 * @param options - Optional thresholds, codegen/glue ports, gap reason, metadata.
 * @returns A governed `BuildDecision`.
 */
export function runBuildLoop(
  taskNeed: CompositionTaskNeed,
  availableTools: ToolLibrary,
  options: RunBuildLoopOptions = {}
): BuildDecision {
  const improvementThreshold = options.improvementThreshold ?? DEFAULT_IMPROVEMENT_THRESHOLD;
  const minObservedInvocations = options.minObservedInvocations ?? DEFAULT_MIN_OBSERVED_INVOCATIONS;

  const composeOptions: ComposeToolOptions = {
    ...(options.composeOptions ?? {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  };

  // First, ask the composition organ for its recommendation: a single tool, a composite, or none.
  // This is READ-ONLY over the library.
  const recommendation = recommendToolOrComposition(availableTools, taskNeed, composeOptions);

  if (recommendation.kind === "single") {
    const tool = recommendation.tool;
    const successRate = recommendation.successRate;

    // Locate the library entry to read its observation count (evidence gate). Read-only.
    const entry = availableTools.entries.get(tool.id);
    const observedInvocations = entry?.invocationCount ?? 0;

    // UNDERPERFORMING? Only when we have ENOUGH evidence (>= minObservedInvocations) AND the learned
    // success rate is at or below the improvement threshold. A tool with no data is never "improve".
    const hasEvidence =
      successRate !== null && observedInvocations >= minObservedInvocations;

    if (hasEvidence && successRate <= improvementThreshold) {
      const improveDecision = buildImproveDecision(
        tool,
        entry,
        successRate,
        improvementThreshold,
        options
      );
      // If (defensively) the forge declines to propose an improvement, fall through to "use".
      if (improveDecision !== null) {
        return improveDecision;
      }
    }

    // Healthy single tool (or insufficient evidence to call it underperforming) → use it directly.
    const rateText = successRate === null ? "no usage data yet" : `success rate ${successRate}`;
    return {
      protocol: OMEGA_BUILD_LOOP_PROTOCOL,
      action: "use",
      tool,
      successRate,
      rationale:
        `Single existing tool "${tool.id}" covers the task (${rateText}); ` +
        `use it directly — no building needed.`
    };
  }

  if (recommendation.kind === "composition") {
    return {
      protocol: OMEGA_BUILD_LOOP_PROTOCOL,
      action: "compose",
      proposal: recommendation.proposal,
      rationale:
        `No single tool covers the task; composed a ${recommendation.proposal.componentToolIds.length}-step ` +
        `pipeline from existing tools (${recommendation.proposal.componentToolIds.join(" → ")}).`
    };
  }

  // recommendation.kind === "none": neither a single tool nor a composition covers the need.
  // This is a genuine capability GAP → invent a NEW tool via the forge organ.
  return buildForgeDecision(taskNeed, availableTools, options);
}

// ---------------------------------------------------------------------------
// Internal: build the "improve" decision from a covering-but-underperforming tool
// ---------------------------------------------------------------------------

/**
 * Construct an `improve` decision for an underperforming covering tool. Reads the library entry to
 * synthesize `ToolUsageStats` for the forge organ. Returns `null` if the forge declines (success rate
 * unexpectedly at/above threshold), so the caller can fall through to `use`.
 *
 * Read-only: never mutates the library entry.
 */
function buildImproveDecision(
  tool: ComposableToolDescriptor,
  entry: ToolLibraryEntry | undefined,
  observedSuccessRate: number,
  improvementThreshold: number,
  options: RunBuildLoopOptions
): ImproveBuildDecision | null {
  // Derive the forge's ToolUsageStats from the (read-only) library entry. The library tracks
  // aggregate success but not per-error-type counts, so we characterize the failure mass as a single
  // deterministic "underperforming" pattern with the count of observed failures.
  const invocationCount = entry?.invocationCount ?? 0;
  const successCount = entry?.successCount ?? 0;
  const failureCount = Math.max(0, invocationCount - successCount);

  const errorPatterns: Record<string, number> =
    failureCount > 0 ? { underperforming: failureCount } : { underperforming: 1 };

  const usageStats: ToolUsageStats = {
    toolName: tool.id,
    // The composition library is version-agnostic; treat the live tool as its baseline version.
    version: "1.0.0",
    successRate: observedSuccessRate,
    errorPatterns,
    ...(entry?.ewmaLatencyMs != null ? { medianLatencyMs: entry.ewmaLatencyMs } : {})
  };

  const improveOptions: ProposeToolImprovementOptions = {
    // Route through the SAME threshold so the forge agrees this tool is underperforming.
    improvementThreshold,
    ...(options.codegenPort !== undefined ? { codegenPort: options.codegenPort } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  };

  const proposal = proposeToolImprovement(usageStats, improveOptions);
  if (proposal === null) {
    // Forge considers the tool well-performing after all — let the caller use it.
    return null;
  }

  return {
    protocol: OMEGA_BUILD_LOOP_PROTOCOL,
    action: "improve",
    proposal,
    tool,
    observedSuccessRate,
    rationale:
      `Single tool "${tool.id}" covers the task but is underperforming ` +
      `(success rate ${observedSuccessRate} <= threshold ${improvementThreshold}); ` +
      `proposing an improvement instead of silently reusing a failing tool.`
  };
}

// ---------------------------------------------------------------------------
// Internal: build the "forge" decision for an uncovered need (genuine gap)
// ---------------------------------------------------------------------------

/**
 * Construct a `forge` decision: derive a `ToolCapabilityGap` from the uncovered task need and route
 * it to `proposeToolForGap`. Deterministic. Read-only over the library (used only to explain WHY
 * nothing covered the need).
 */
function buildForgeDecision(
  taskNeed: CompositionTaskNeed,
  availableTools: ToolLibrary,
  options: RunBuildLoopOptions
): ForgeBuildDecision {
  // The forge addresses ONE capability per tool. Use the first required tag as the headline
  // capability (deterministic), falling back to a slug of the description for tag-less needs.
  const headlineCapability =
    taskNeed.requiredCapabilityTags[0] ?? slugifyDescription(taskNeed.description);

  const toolCount = availableTools.entries.size;
  const reason =
    options.gapReason ??
    `No existing tool and no composition of the ${toolCount} available tool(s) covers ` +
      `the required capabilities [${taskNeed.requiredCapabilityTags.join(", ")}] for task: ` +
      `${taskNeed.description}.`;

  const gap: ToolCapabilityGap = {
    capability: headlineCapability,
    reason,
    taskContext: {
      description: taskNeed.description,
      requiredCapabilityTags: [...taskNeed.requiredCapabilityTags]
    }
  };

  const forgeOptions: ProposeToolForGapOptions = {
    ...(options.codegenPort !== undefined ? { codegenPort: options.codegenPort } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  };

  const proposal = proposeToolForGap(gap, forgeOptions);

  return {
    protocol: OMEGA_BUILD_LOOP_PROTOCOL,
    action: "forge",
    proposal,
    gap,
    rationale:
      `No tool and no composition covers capability "${headlineCapability}"; ` +
      `forging a new tool for the gap (proposal is fail-closed, must be verified before use).`
  };
}

/** Deterministically slugify a task description into a capability-name fallback. Pure. */
function slugifyDescription(description: string): string {
  const slug = description
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return slug || "uncovered_capability";
}

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

/** Type guard: true iff `value` is a `BuildDecision` produced by this loop. */
export function isBuildDecision(value: unknown): value is BuildDecision {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record["protocol"] !== OMEGA_BUILD_LOOP_PROTOCOL) {
    return false;
  }
  const action = record["action"];
  return action === "use" || action === "compose" || action === "forge" || action === "improve";
}

/** Narrowing guard for the `use` variant. */
export function isUseDecision(value: BuildDecision): value is UseBuildDecision {
  return value.action === "use";
}

/** Narrowing guard for the `compose` variant. */
export function isComposeDecision(value: BuildDecision): value is ComposeBuildDecision {
  return value.action === "compose";
}

/** Narrowing guard for the `forge` variant. */
export function isForgeDecision(value: BuildDecision): value is ForgeBuildDecision {
  return value.action === "forge";
}

/** Narrowing guard for the `improve` variant. */
export function isImproveDecision(value: BuildDecision): value is ImproveBuildDecision {
  return value.action === "improve";
}

// Re-export the composition helper so callers can build a single-tool-coverage proposal probe
// without importing the composition organ directly. (Read-only convenience; unchanged behaviour.)
export { composeTool };
