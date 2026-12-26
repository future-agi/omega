/**
 * `omega-tool-composition/v0` — Tool composition + tool-learning organ.
 *
 * ## Motivation
 *
 * Humans build complex capabilities by COMPOSING existing tools into pipelines ("build a machine from
 * parts"). Voyager's growing skill library demonstrated that an agent that can accumulate and reuse
 * composed capabilities improves dramatically over time. This module provides two complementary surfaces:
 *
 * 1. **Tool composition** — `composeTool(availableTools, taskNeed, options)`: given a task that requires
 *    a SEQUENCE of capabilities no single existing tool covers, propose a COMPOSITE tool that chains the
 *    relevant tools (tool-A output → tool-B input → …). If ONE existing tool already covers the task,
 *    no composite is proposed (don't over-compose).
 *
 * 2. **Tool learning** — a `ToolLibrary` of known tools + usage statistics, `learnToolUsage` to update
 *    the library as the agent observes outcomes, and `recommendToolOrComposition` to pick the best single
 *    tool or compose one from parts — getting better at selection over time.
 *
 * ## Governance invariants (fail-closed)
 *
 * - A composite is ALWAYS a PROPOSAL (`status:"proposed"`, `verified:false`, `trusted:false`). It is
 *   NEVER auto-trusted. A caller must pass it through the skill-artifact + sandbox supply chain before
 *   treating it as usable. This mirrors `omega-tool-forge/v0`'s invariants.
 * - A task already served by ONE existing tool ⇒ `composeTool` returns `null` (anti-over-compose).
 * - The dataflow is EXPLICIT: each step names its source tool id, its output key, and the target tool id
 *   + input key it feeds into. The composite is reversible: the component tool ids are always listed.
 * - Codegen glue is an INJECTED port. Core holds no model calls or I/O. Default = deterministic stub.
 * - Pure + deterministic: identical inputs → identical proposals. No `Math.random`, no `Date.now`, no I/O.
 * - Default-OFF: nothing in the existing runtime constructs this module.
 *
 * ## Contrast with `tool-forge.ts`
 *
 * - `tool-forge` CREATE a new tool for a GAP (no tool exists) or IMPROVES an underperforming tool.
 * - `tool-composition` COMPOSES a complex tool FROM existing tools (all components already exist).
 *   There is no gap, only a task needing a multi-step pipeline.
 *
 * ## Wiring
 *
 * ```ts
 * // Compose from parts (deterministic stub):
 * const result = composeTool(myTools, { description: "fetch a URL and parse its JSON" });
 * if (result !== null) { // pass result.proposal through supply chain before use }
 *
 * // Library learning:
 * const lib = createToolLibrary(myTools);
 * learnToolUsage(lib, { toolId: "fetch_url", outcome: "success", latencyMs: 120 });
 * const rec = recommendToolOrComposition(lib, { description: "fetch a URL" });
 * ```
 */

import { attachedToolAnnotations, reservedCompositeNameReason } from "./attached-tool-annotations.js";
import { runNestedToolCall } from "./nested-tool-call.js";
import type { JsonObject, JsonValue, ToolDefinition, ToolExecutionContext, ToolResult } from "./types.js";

export const OMEGA_TOOL_COMPOSITION_PROTOCOL = "omega-tool-composition/v0" as const;

// ---------------------------------------------------------------------------
// Tool descriptor (lightweight, composition-internal)
// ---------------------------------------------------------------------------

/**
 * A minimal tool descriptor used by the composition engine. Only carries the fields needed for
 * matching and dataflow reasoning — not the full `ToolDefinition` (no `execute` pointer).
 * A caller converts its `ToolDefinition` objects to `ComposableToolDescriptor` before calling
 * `composeTool` / `createToolLibrary`.
 */
export interface ComposableToolDescriptor {
  /** Stable, canonical tool id (matches `ToolDefinition.name`). */
  readonly id: string;
  /** Human/agent-readable description of what the tool does. */
  readonly description: string;
  /**
   * Capability tags — the semantic capabilities this tool provides (e.g. `["fetch_url", "http"]`).
   * Used for coverage matching and composition candidate selection.
   */
  readonly capabilityTags: readonly string[];
  /** The primary input key (the field in the tool's JSON input the tool needs to start). */
  readonly primaryInputKey: string;
  /** The primary output key (the field in the tool's JSON output it produces). */
  readonly primaryOutputKey: string;
  /** Whether this tool is read-only (informational; non-mutating tools compose more safely). */
  readonly readOnly?: boolean;
}

// ---------------------------------------------------------------------------
// Task need
// ---------------------------------------------------------------------------

/**
 * Describes the task a caller needs a tool (or composition) to serve.
 * `requiredCapabilityTags` lists the capabilities the task needs in order — the engine
 * matches these against the available tool descriptors to determine coverage.
 */
export interface CompositionTaskNeed {
  /** Human/agent-readable description of the task (for audit + proposal description). */
  readonly description: string;
  /**
   * The ORDERED list of capability tags the task requires. If ONE tool covers ALL tags, no
   * composition is needed. If no single tool covers all of them, the engine tries to chain tools
   * to cover the sequence.
   *
   * An empty list ⇒ no coverage can be determined ⇒ `composeTool` returns `null`.
   */
  readonly requiredCapabilityTags: readonly string[];
}

// ---------------------------------------------------------------------------
// Dataflow step + composite structure
// ---------------------------------------------------------------------------

/**
 * One step in a composed tool's dataflow chain. Describes which tool produces output and
 * which tool receives it as input. The chain is reversible from this representation alone.
 */
export interface CompositionDataflowStep {
  /** 0-based index of this step in the chain. */
  readonly stepIndex: number;
  /** The tool id that PRODUCES output at this step. */
  readonly sourceToolId: string;
  /**
   * The output key the source tool produces. The next step receives this value under
   * `targetInputKey`. For the first step, the data comes from the caller's original input.
   */
  readonly sourceOutputKey: string;
  /**
   * The tool id that CONSUMES this step's output as input (i.e. the next tool in the chain).
   * Absent on the final step (the last tool has no downstream consumer inside the composition).
   */
  readonly targetToolId?: string;
  /** The input key the target tool expects to receive this step's output under. */
  readonly targetInputKey?: string;
  /**
   * The capability tag this step satisfies (one of `requiredCapabilityTags`). Present for
   * traceability: a reviewer can map each step back to the task need it covers.
   */
  readonly satisfiedCapability: string;
}

/**
 * The proposed composite tool structure. `componentToolIds` is the ORDERED list of all component
 * tool ids used; `dataflow` is the explicit step-by-step wiring. Both fields together make the
 * composite fully reversible: given `componentToolIds` and `dataflow`, a caller can reconstruct
 * the exact chain.
 *
 * The `implementationRef` is an OPAQUE reference to the glue code (injected port). The composite
 * is NOT usable until it passes the supply chain (`verified:false`).
 */
export interface CompositeToolProposal {
  readonly protocol: typeof OMEGA_TOOL_COMPOSITION_PROTOCOL;
  /** Always "proposed" — composites are never auto-trusted. */
  readonly status: "proposed";
  /** The task need this composite was built for (for audit). */
  readonly taskNeed: CompositionTaskNeed;
  /**
   * Deterministic composite tool name: `composed_<component-ids-joined-by-+>`.
   * E.g. `composed_fetch_url+parse_json+summarize`.
   */
  readonly composedName: string;
  /** Human-readable description of the full composition. */
  readonly composedDescription: string;
  /**
   * The ORDERED list of component tool ids. Reversible: given this list and `dataflow`,
   * the caller can reconstruct the full chain. Length ≥ 2 (a single-tool coverage path
   * is never a composite — `composeTool` returns `null` in that case).
   */
  readonly componentToolIds: readonly string[];
  /** The explicit dataflow: one step per component tool, describing output→input wiring. */
  readonly dataflow: readonly CompositionDataflowStep[];
  /**
   * Opaque reference to the injected glue code (default: deterministic stub). The actual
   * implementation lives outside this proposal. Must be sandboxed + scanned before use.
   */
  readonly implementationRef: string;
  /**
   * Always false. A composite is not trusted until the caller passes it through
   * sandbox execution + skill-artifact verification.
   */
  readonly verified: false;
  /**
   * Always false. The proposal is never applied without the caller explicitly choosing to do so.
   */
  readonly trusted: false;
  /**
   * Governance requirement: both sandbox execution AND skill-artifact verification MUST pass
   * before the composite is trusted. Structural, not advisory.
   */
  readonly requiredVerificationSteps: readonly ["sandbox_execution", "skill_artifact_verification"];
  /** Optional metadata forwarded to the caller. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Composition glue port
// ---------------------------------------------------------------------------

/**
 * The injected glue-code port. Core holds no model calls or codegen; a real system injects this.
 * The default is a deterministic stub (stable for tests + offline evaluation).
 *
 * `generateGlueRef` returns a stable, opaque reference to the glue code that wires the chain together.
 */
export interface CompositionGluePort {
  /**
   * Given the ordered component tool ids and the dataflow, return a stable implementation reference.
   * Must be deterministic for identical inputs.
   */
  generateGlueRef(componentToolIds: readonly string[], dataflow: readonly CompositionDataflowStep[]): string;
}

const DEFAULT_GLUE_PORT: CompositionGluePort = {
  generateGlueRef(componentToolIds: readonly string[]): string {
    // Stable: derived purely from the component tool ids in order. No Math.random, no Date.now.
    return `compose:stub:${componentToolIds.join("+")}:v1`;
  }
};

// ---------------------------------------------------------------------------
// composeTool options
// ---------------------------------------------------------------------------

export interface ComposeToolOptions {
  /**
   * The glue-code port to use. Default: deterministic stub. Inject a real codegen system for
   * production use.
   */
  readonly gluePort?: CompositionGluePort;
  /** Optional metadata to attach to the proposal. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// composeTool — the core composition function
// ---------------------------------------------------------------------------

/**
 * Given a set of available tools and a task need, propose a COMPOSITE tool that chains existing tools
 * to cover the required capabilities in order.
 *
 * Returns `null` when:
 * - `requiredCapabilityTags` is empty (no coverage can be determined).
 * - A SINGLE existing tool already covers ALL required capability tags (don't over-compose).
 * - No combination of the available tools covers all required tags (cannot compose a valid chain).
 *
 * Returns a `CompositeToolProposal` (status:"proposed", verified:false, trusted:false) when a valid
 * multi-tool chain is found that covers all required capability tags in order.
 *
 * Pure + deterministic for identical inputs with the default stub. No I/O, no randomness.
 *
 * @param availableTools - The tools the agent currently has available.
 * @param taskNeed - The task requiring a combination of capabilities.
 * @param options - Optional: glue-code port override, metadata.
 * @returns A `CompositeToolProposal`, or `null` if composition is not needed or not possible.
 */
export function composeTool(
  availableTools: readonly ComposableToolDescriptor[],
  taskNeed: CompositionTaskNeed,
  options: ComposeToolOptions = {}
): CompositeToolProposal | null {
  const { requiredCapabilityTags } = taskNeed;

  // Empty requirement → nothing to compose.
  if (requiredCapabilityTags.length === 0) {
    return null;
  }

  // Check if ONE single tool already covers ALL required capability tags (anti-over-compose).
  const singleCovering = findSingleCoveringTool(availableTools, requiredCapabilityTags);
  if (singleCovering !== null) {
    // A single tool covers it — do NOT compose.
    return null;
  }

  // Greedily match each required capability tag to the best tool from `availableTools`.
  // Strategy: for each required tag in order, pick the tool whose capabilityTags includes that tag
  // (choosing the tool that also covers the most remaining required tags, for greedy compactness).
  const chain = buildChain(availableTools, requiredCapabilityTags);
  if (chain === null) {
    // Cannot cover all required capabilities with the available tools.
    return null;
  }

  const gluePort = options.gluePort ?? DEFAULT_GLUE_PORT;

  // Build the dataflow: one step per tool in the chain. Each step wires source → target.
  const componentToolIds = chain.map((entry) => entry.tool.id);
  const dataflow = buildDataflow(chain);

  const implementationRef = gluePort.generateGlueRef(componentToolIds, dataflow);

  // Deterministic composite name: `composed_<ids-joined-by-+>`.
  const composedName = `composed_${componentToolIds.join("+")}`;

  // Description cites every component tool + the task.
  const componentList = componentToolIds.join(" → ");
  const composedDescription =
    `Composite tool for: ${taskNeed.description}. ` +
    `Chains: ${componentList}. ` +
    `Covers capabilities: ${requiredCapabilityTags.join(", ")}.`;

  const proposal: CompositeToolProposal = {
    protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL,
    status: "proposed",
    taskNeed,
    composedName,
    composedDescription,
    componentToolIds,
    dataflow,
    implementationRef,
    verified: false,
    trusted: false,
    requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"],
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  };

  return proposal;
}

// ---------------------------------------------------------------------------
// Internal chain-building helpers (pure, deterministic)
// ---------------------------------------------------------------------------

interface ChainEntry {
  readonly tool: ComposableToolDescriptor;
  /** The capability tag this entry satisfies. */
  readonly satisfiedCapability: string;
}

/**
 * Find a single tool that covers ALL required capability tags. Returns `null` if none does.
 * Pure, deterministic. Used to enforce the anti-over-compose invariant.
 */
function findSingleCoveringTool(
  tools: readonly ComposableToolDescriptor[],
  required: readonly string[]
): ComposableToolDescriptor | null {
  for (const tool of tools) {
    if (required.every((tag) => tool.capabilityTags.includes(tag))) {
      return tool;
    }
  }
  return null;
}

/**
 * Greedily build a chain of tools that covers each required capability tag in order.
 *
 * For each required tag (in order), picks the tool whose `capabilityTags` includes that tag
 * AND covers the most not-yet-satisfied additional tags (greedy max-coverage selection). A tool
 * that was already selected for a prior step is NOT reselected (each tool appears at most once in
 * the chain — avoids cycles, keeps the composition reversible). Returns `null` if any required
 * tag cannot be covered.
 */
function buildChain(
  tools: readonly ComposableToolDescriptor[],
  required: readonly string[]
): ChainEntry[] | null {
  const chain: ChainEntry[] = [];
  const usedToolIds = new Set<string>();
  // Track which required tags are still unsatisfied (for max-coverage heuristic).
  const remainingRequired = new Set<string>(required);

  for (const tag of required) {
    // Already satisfied by a prior step's tool (which covered multiple tags).
    if (!remainingRequired.has(tag)) {
      continue;
    }

    // Find the best candidate for this tag: must support `tag`, not yet used, and cover as many
    // remaining required tags as possible (greedy max-coverage). Tie-break: first in list (stable).
    let bestTool: ComposableToolDescriptor | null = null;
    let bestExtraCoverage = -1;

    for (const tool of tools) {
      if (usedToolIds.has(tool.id)) continue;
      if (!tool.capabilityTags.includes(tag)) continue;

      // How many other still-remaining required tags does this tool also cover?
      const extraCoverage = tool.capabilityTags.filter(
        (t) => remainingRequired.has(t) && t !== tag
      ).length;

      if (extraCoverage > bestExtraCoverage) {
        bestTool = tool;
        bestExtraCoverage = extraCoverage;
      }
    }

    if (bestTool === null) {
      // No available tool covers this required capability → cannot compose.
      return null;
    }

    // Mark ALL of this tool's required tags as satisfied (greedy).
    for (const coveredTag of bestTool.capabilityTags) {
      remainingRequired.delete(coveredTag);
    }

    usedToolIds.add(bestTool.id);
    chain.push({ tool: bestTool, satisfiedCapability: tag });
  }

  // Safety check: chain must have ≥ 2 tools (a single-tool result should have been caught above).
  if (chain.length < 2) {
    return null;
  }

  return chain;
}

/**
 * Build the explicit dataflow array from a chain of tools.
 * Each step wires sourceToolId.sourceOutputKey → targetToolId.targetInputKey.
 * The last step has no target (it feeds the caller).
 */
function buildDataflow(chain: readonly ChainEntry[]): CompositionDataflowStep[] {
  return chain.map((entry, i): CompositionDataflowStep => {
    const nextEntry = chain[i + 1];
    return {
      stepIndex: i,
      sourceToolId: entry.tool.id,
      sourceOutputKey: entry.tool.primaryOutputKey,
      ...(nextEntry !== undefined
        ? {
            targetToolId: nextEntry.tool.id,
            targetInputKey: nextEntry.tool.primaryInputKey
          }
        : {}),
      satisfiedCapability: entry.satisfiedCapability
    };
  });
}

// ---------------------------------------------------------------------------
// ToolLibrary — the tool-learning surface
// ---------------------------------------------------------------------------

/**
 * Per-tool usage statistics tracked in the library. These grow over time as the agent
 * observes outcomes (`learnToolUsage`) and inform `recommendToolOrComposition`.
 */
export interface ToolLibraryEntry {
  readonly descriptor: ComposableToolDescriptor;
  /**
   * Total number of times this tool has been invoked (successful + failed).
   * Starts at 0. Used to weight the success rate.
   */
  invocationCount: number;
  /**
   * Number of successful invocations. `successRate = successCount / invocationCount` when
   * `invocationCount > 0`. Starts at 0.
   */
  successCount: number;
  /**
   * Exponentially-weighted moving average latency in milliseconds. Updated via
   * `learnToolUsage` when `latencyMs` is provided. Starts at `null` (no data).
   * Weight α = 0.3 (recent observations matter more; EWMAᵢ = α·xᵢ + (1−α)·EWMAᵢ₋₁).
   */
  ewmaLatencyMs: number | null;
  /**
   * Structured task descriptions under which this tool was successfully invoked.
   * Kept as a capped list (last `WHEN_TO_USE_WINDOW` entries) so `recommendToolOrComposition`
   * can do lightweight string matching against prior successful task contexts.
   */
  successfulTaskContexts: string[];
}

/**
 * The ToolLibrary: the known set of tools + their accumulated usage statistics. Grows over time.
 * Created via `createToolLibrary`; updated via `learnToolUsage`.
 */
export interface ToolLibrary {
  readonly protocol: typeof OMEGA_TOOL_COMPOSITION_PROTOCOL;
  /** All registered tools, keyed by their canonical id. */
  readonly entries: Map<string, ToolLibraryEntry>;
}

/** How many recent successful task contexts to keep per tool (sliding window, capped). */
const WHEN_TO_USE_WINDOW = 20;

/** EWM alpha for latency smoothing (0.3 = recent data weighted more; stable long-run average). */
const EWMA_ALPHA = 0.3;

/**
 * Create a `ToolLibrary` from an initial set of tool descriptors. All tools start with zero
 * usage statistics. The library is mutable (updated via `learnToolUsage`).
 *
 * Pure: no I/O, no randomness.
 *
 * @param tools - The initial set of tools to register.
 * @returns A `ToolLibrary` with zero-initialized statistics for each tool.
 */
export function createToolLibrary(tools: readonly ComposableToolDescriptor[]): ToolLibrary {
  const entries = new Map<string, ToolLibraryEntry>();
  for (const descriptor of tools) {
    entries.set(descriptor.id, {
      descriptor,
      invocationCount: 0,
      successCount: 0,
      ewmaLatencyMs: null,
      successfulTaskContexts: []
    });
  }
  return { protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL, entries };
}

// ---------------------------------------------------------------------------
// learnToolUsage — the learning update function
// ---------------------------------------------------------------------------

/**
 * A single usage event, representing one tool invocation and its outcome.
 */
export interface ToolUsageEvent {
  /** The id of the tool that was invoked. */
  readonly toolId: string;
  /** The outcome of the invocation. */
  readonly outcome: "success" | "failure";
  /** Optional measured latency in milliseconds. Used to update the EWMA latency. */
  readonly latencyMs?: number;
  /**
   * Optional task context description (the task the agent was trying to solve when it used this
   * tool). Stored in the library (up to `WHEN_TO_USE_WINDOW`) to improve future recommendations.
   */
  readonly taskContext?: string;
}

/**
 * Update a `ToolLibrary` with a new usage event. The library is mutated in-place.
 * Unknown tool ids are silently ignored (the library is an open-world snapshot; new tools
 * may not have been registered yet).
 *
 * - `invocationCount` incremented by 1.
 * - `successCount` incremented by 1 on success.
 * - `ewmaLatencyMs` updated via EWMA (α=0.3) if `latencyMs` is provided.
 * - `successfulTaskContexts` extended (capped at `WHEN_TO_USE_WINDOW`) on success if `taskContext` is given.
 *
 * Pure update: no I/O, no external state. Deterministic given the same sequence of events.
 *
 * @param library - The library to update (mutated in-place).
 * @param event - The usage event to record.
 */
export function learnToolUsage(library: ToolLibrary, event: ToolUsageEvent): void {
  const entry = library.entries.get(event.toolId);
  if (entry === undefined) {
    // Unknown tool id — silently ignore (open-world, fail-open for new tools).
    return;
  }

  entry.invocationCount += 1;

  if (event.outcome === "success") {
    entry.successCount += 1;

    if (event.taskContext !== undefined) {
      entry.successfulTaskContexts.push(event.taskContext);
      // Cap the window to avoid unbounded growth.
      if (entry.successfulTaskContexts.length > WHEN_TO_USE_WINDOW) {
        entry.successfulTaskContexts.shift();
      }
    }
  }

  if (event.latencyMs !== undefined) {
    if (entry.ewmaLatencyMs === null) {
      // First data point: seed the EWMA.
      entry.ewmaLatencyMs = event.latencyMs;
    } else {
      entry.ewmaLatencyMs = EWMA_ALPHA * event.latencyMs + (1 - EWMA_ALPHA) * entry.ewmaLatencyMs;
    }
  }
}

// ---------------------------------------------------------------------------
// recommendToolOrComposition — selection using learned statistics
// ---------------------------------------------------------------------------

/**
 * The result of a `recommendToolOrComposition` call.
 */
export type ToolRecommendation =
  | {
      /** A single existing tool was found. Use it directly — no composition needed. */
      readonly kind: "single";
      readonly tool: ComposableToolDescriptor;
      /** The tool's current success rate in [0, 1]. `null` if not yet invoked. */
      readonly successRate: number | null;
    }
  | {
      /** No single tool covers the task; a composite was proposed. */
      readonly kind: "composition";
      readonly proposal: CompositeToolProposal;
    }
  | {
      /** Neither a single tool nor a composition covers the task. */
      readonly kind: "none";
    };

export interface RecommendOptions extends ComposeToolOptions {
  /**
   * Minimum success rate a tool must have to be recommended (avoids recommending a tool
   * that is known to perform poorly). Default: 0 (any tool with data qualifies; tools with
   * no data are ranked by capability-tag coverage alone). Set to e.g. 0.5 to exclude poor tools.
   */
  readonly minSuccessRate?: number;
}

/**
 * Given a `ToolLibrary` and a `CompositionTaskNeed`, pick the BEST single tool if one fits, or
 * propose a composition from parts if multiple tools are needed. Uses accumulated usage statistics
 * (success rate, recent task contexts) to rank candidate tools — the agent gets better at selection
 * as it observes more outcomes.
 *
 * Selection rules (in priority order):
 * 1. Find all tools whose `capabilityTags` cover ALL required tags.
 * 2. Among those, prefer the one with the highest success rate (learned); among ties, prefer higher
 *    `invocationCount` (more data = more confident); among ties, first in library insertion order.
 * 3. If the winning tool's success rate is below `minSuccessRate`, skip it and fall through to
 *    composition (the library "knows" this tool is unreliable for this task class).
 * 4. If no single tool qualifies, delegate to `composeTool` with the full library as available tools.
 * 5. If composition also fails, return `{ kind: "none" }`.
 *
 * Pure + deterministic for identical library state and task need.
 *
 * @param library - The tool library (with accumulated statistics).
 * @param taskNeed - The task to serve.
 * @param options - Optional: min success rate filter, glue-code port override.
 * @returns A `ToolRecommendation`.
 */
export function recommendToolOrComposition(
  library: ToolLibrary,
  taskNeed: CompositionTaskNeed,
  options: RecommendOptions = {}
): ToolRecommendation {
  const minSuccessRate = options.minSuccessRate ?? 0;
  const { requiredCapabilityTags } = taskNeed;

  // Find all single-tool candidates that cover all required tags.
  const candidates: Array<{ entry: ToolLibraryEntry; successRate: number | null }> = [];

  for (const entry of library.entries.values()) {
    if (requiredCapabilityTags.every((tag) => entry.descriptor.capabilityTags.includes(tag))) {
      const successRate =
        entry.invocationCount > 0 ? entry.successCount / entry.invocationCount : null;
      candidates.push({ entry, successRate });
    }
  }

  if (candidates.length > 0) {
    // Sort: highest success rate first; ties broken by invocationCount desc; then insertion order.
    candidates.sort((a, b) => {
      // Tools with data rank above tools without data.
      const aRate = a.successRate ?? -1;
      const bRate = b.successRate ?? -1;
      if (bRate !== aRate) return bRate - aRate;
      // Tie-break: more invocations = more confident estimate.
      return b.entry.invocationCount - a.entry.invocationCount;
    });

    const best = candidates[0];
    // Safe: candidates.length > 0 guarantees best is defined.
    const bestCandidate = best!;
    const bestRate = bestCandidate.successRate;

    // If the best tool's known success rate is at or above the minimum, recommend it.
    if (bestRate === null || bestRate >= minSuccessRate) {
      return {
        kind: "single",
        tool: bestCandidate.entry.descriptor,
        successRate: bestRate
      };
    }
    // Best known tool is below the minimum success rate — fall through to composition.
  }

  // No qualifying single tool — try composing from the full library.
  const allDescriptors = Array.from(library.entries.values()).map((e) => e.descriptor);
  const proposal = composeTool(allDescriptors, taskNeed, options);

  if (proposal !== null) {
    return { kind: "composition", proposal };
  }

  return { kind: "none" };
}

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

/** Type guard: true iff `value` is a `CompositeToolProposal`. */
export function isCompositeToolProposal(value: unknown): value is CompositeToolProposal {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)["protocol"] === OMEGA_TOOL_COMPOSITION_PROTOCOL &&
    (value as Record<string, unknown>)["status"] === "proposed" &&
    "componentToolIds" in value &&
    "dataflow" in value &&
    (value as Record<string, unknown>)["verified"] === false &&
    (value as Record<string, unknown>)["trusted"] === false
  );
}

/** Type guard: true iff `value` is a `ToolLibrary`. */
export function isToolLibrary(value: unknown): value is ToolLibrary {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)["protocol"] === OMEGA_TOOL_COMPOSITION_PROTOCOL &&
    (value as Record<string, unknown>)["entries"] instanceof Map
  );
}

// ---------------------------------------------------------------------------
// Composite materialization — turn a proposal into a REAL callable tool
// ---------------------------------------------------------------------------

/**
 * The registry surface a composite needs: `execute` runs a component tool by id, and `get` returns its
 * definition, whose approval policy the composite reads. `createComposedToolFromProposal` refuses a registry
 * without `get` (a `ToolRegistry` has both).
 */
export interface CompositionExecRegistry {
  execute(name: string, input: JsonObject, context: ToolExecutionContext): Promise<ToolResult>;
  get?(name: string): ToolDefinition | undefined;
}

/**
 * Materialize a {@link CompositeToolProposal} into a GENUINELY CALLABLE `ToolDefinition` whose
 * `execute` RUNS the dataflow chain through the live registry — call component 1 with the caller's
 * input, pipe its `sourceOutputKey` value into component 2 under `targetInputKey`, and so on, then
 * return the final tool's output. This is the real composition the proposal only PLANNED: new tools
 * built from the building blocks of existing tools, actually executed (not a stub `compose:stub:...`
 * reference).
 *
 * Approval: the tool asks wherever a component would. It carries the strictest approval policy of the components its
 * registry holds when it is built, the highest risk among those that ask (at least `medium`) and their permissions,
 * and is `openWorld` or `destructive` when one is. In a run each step goes through these checks of a call from the
 * model: `toolCallLimits`, `beforeTool` and `afterTool` middleware, input schema, approval, pre-action authorization,
 * syscall check and timeout (the agent's tool allowlist, `maxToolCalls` and `toolCallBudget` apply to the composite's
 * own call). So a step whose tool needs approval goes to `approveTool` under that tool's name and arguments, and runs
 * with the arguments the approver approved. A refused step throws, naming the step. Called outside a run, with no one
 * to ask, a step whose tool needs approval is refused, and the others run through `registry.execute`.
 * Throws when `registry` has no `get`, since the components' policies cannot be read, and when `composedName` is the
 * name of one of Omega's own tools, which a composite may not take.
 *
 * Fail-closed: a component that is missing or returns `ok:false` THROWS (the registry's catch turns it
 * into an `ok:false` ToolResult for the caller) rather than silently producing a wrong answer.
 *
 * The returned tool returns the forged function's RAW output (the registry wraps it into
 * `ToolResult.content`), mirroring the forge-tool materialization contract.
 */
export function createComposedToolFromProposal(
  proposal: CompositeToolProposal,
  registry: CompositionExecRegistry
): ToolDefinition {
  const reserved = reservedCompositeNameReason(proposal.composedName);
  if (reserved !== undefined) throw new Error(`composed tool '${proposal.composedName}': ${reserved}`);
  const get = registry.get;
  if (get === undefined) {
    throw new Error(
      `composed tool '${proposal.composedName}': the registry has no get(name), so the approval policy of its components cannot be read`
    );
  }
  const lookup = (name: string): ToolDefinition | undefined => get.call(registry, name);
  const steps = [...proposal.dataflow].sort((a, b) => a.stepIndex - b.stepIndex);
  const components = steps.map((step) => lookup(step.sourceToolId)).filter((d): d is ToolDefinition => d !== undefined);
  return {
    name: proposal.composedName,
    description: proposal.composedDescription,
    inputSchema: { type: "object", properties: {} },
    annotations: attachedToolAnnotations({ kind: "composite", name: proposal.composedName, steps: steps.map((step) => step.sourceToolId), components }),
    execute: async (input, ctx): Promise<JsonValue> => {
      let currentInput: JsonObject = { ...(input as JsonObject) };
      delete (currentInput as Record<string, unknown>).callId;
      let lastContent: JsonValue = null;
      for (const [position, step] of steps.entries()) {
        const component = lookup(step.sourceToolId);
        const outcome = component === undefined
          ? await runNestedToolCall(ctx, step.sourceToolId, currentInput)
          : await runNestedToolCall(ctx, component, currentInput, async (input) => {
            const res = await registry.execute(step.sourceToolId, inputOfCall(input, `${proposal.composedName}_${step.stepIndex}`), ctx);
            if (!res.ok) throw new Error(res.error ?? "tool returned an error");
            return res.content;
          });
        if (outcome === undefined) {
          throw new Error(`composed tool '${proposal.composedName}' references missing component '${step.sourceToolId}'`);
        }
        if (!outcome.ok && outcome.refused) {
          const ran = steps.slice(0, position).map((earlier) => earlier.sourceToolId), reason = outcome.error.replace(/\.+$/, ""); // one period after it
          throw new Error(
            `composed tool '${proposal.composedName}' stopped at step ${step.stepIndex} (${step.sourceToolId}): ${reason}. ` +
              (ran.length > 0 ? `Steps that already ran: ${ran.join(", ")}.` : "No step ran.")
          );
        }
        if (!outcome.ok) {
          throw new Error(`composed tool '${proposal.composedName}' step ${step.stepIndex} (${step.sourceToolId}) failed: ${outcome.error}`);
        }
        lastContent = outcome.content;
        // Pipe this step's output into the next tool's input (when there is a downstream consumer).
        if (step.targetToolId !== undefined && step.targetInputKey !== undefined) {
          const produced =
            typeof outcome.content === "object" && outcome.content !== null && !Array.isArray(outcome.content)
              ? (outcome.content as JsonObject)[step.sourceOutputKey]
              : outcome.content;
          currentInput = { [step.targetInputKey]: produced ?? null };
        }
      }
      return lastContent;
    }
  };
}

// Imported last (imports are hoisted) so the lines above keep their numbers: the docs cite them.
import { inputOfCall } from "./given-call-id.js";
