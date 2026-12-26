/**
 * embodiment-profile.ts
 *
 * Protocol: `omega-embodiment-profile/v0`.
 *
 * UNIFIED EMBODIMENT PROFILE ASSEMBLER — the keystone that composes the four/five
 * embodiment organs into a single governed, opt-in agent profile. The CLI
 * code-worker adapter imports this module; the existing runtime patches that
 * inline the same organs should be replaced with a call to
 * `createEmbodimentProfile`.
 *
 * ORGANS COMPOSED (NEVER reimplemented):
 *   - EmbodiedMemoryLoop     (omega-embodied-memory-loop/v0)    recall/remember/consolidate/export
 *   - EmbodiedLayeredMemory  (omega-embodied-layered-memory/v0) optional private/shared scoped memory
 *   - EmbodiedToolLoop       (omega-embodied-tool-loop/v0)       recordToolOutcome/recommendTool/adoptTool/proposeForge/proposeImprovement
 *   - EmbodiedLearningLoop   (omega-embodied-learning-loop/v0)   captureOutcome
 *   - DualProcessRouter      (omega-dual-process/v0)             route (fast vs. slow)
 *   - BiasGuard              (omega-bias-guard/v0)               evaluate (hold-back gate)
 *
 * API (exact surface for callers):
 *
 *   createEmbodimentProfile(options)
 *     -> EmbodimentAgentProfile | undefined
 *        Returns `undefined` when `enabled` is false/absent (DEFAULT-OFF).
 *        When enabled, returns a profile with:
 *          .beforeTurn(context) -> Promise<BeforeTurnResult>
 *              memory recall addendum + dual-process routing decision
 *          .afterTurn(context, outcome) -> Promise<AfterTurnResult>
 *              remember + recordToolOutcome + captureOutcome (fan-out to all three organs)
 *          .consolidateIfDue() -> Promise<ConsolidateIfDueReceipt>
 *              delegates to the memory loop (reversible)
 *          .debias(record) -> BiasGuardResult
 *              runs the bias guard over any proposal
 *          .memory: EmbodiedMemoryLoop (legacy direct access for advanced callers)
 *          .layeredMemory?: EmbodiedLayeredMemory (only when layeredMemory.enabled)
 *          .promoteMemory?(): governed private → shared promotion
 *          .tools: EmbodiedToolLoop
 *          .learning: EmbodiedLearningLoop
 *          .dualProcess: { route(signal): DualProcessRoutingDecision }
 *          .guard: BiasGuard
 *          .protocol: typeof OMEGA_EMBODIMENT_PROFILE_PROTOCOL
 *
 * Design invariants:
 *   - DEFAULT-OFF: `enabled` absent/false → `undefined` returned, zero side-effects.
 *   - COMPOSED, NOT REIMPLEMENTED: every method delegates to the real organ.
 *   - DETERMINISTIC: clock, similarity, sinks are all injected; same inputs → same state.
 *   - GOVERNED/REVERSIBLE: consolidation is delegated to EmbodiedMemoryLoop (which is reversible).
 *   - exactOptionalPropertyTypes + noUncheckedIndexedAccess ON (inherited from tsconfig.base.json).
 */

import {
  EmbodiedMemoryLoop,
  type EmbodiedMemoryLoopOptions,
  type ConsolidateIfDueReceipt
} from "./embodied-memory-loop.js";

import {
  createEmbodiedLayeredMemory,
  type EmbodiedLayeredMemory,
  type EmbodiedLayeredMemoryOptions,
  type EmbodiedPromoteReceipt
} from "./embodied-layered-memory.js";

import {
  createEmbodiedToolLoop,
  type EmbodiedToolLoop
} from "./embodied-tool-loop.js";

import {
  EmbodiedLearningLoop,
  InMemoryEmbodiedLearningSink,
  type EmbodiedLearningSink,
  type EmbodiedCaptureOutcome,
  type EmbodiedLearningLoopOptions
} from "./embodied-learning-loop.js";

import {
  createDualProcessRouter,
  type DualProcessPolicy,
  type DualProcessRoutingDecision,
  type DualProcessSignal
} from "./dual-process.js";

import {
  createBiasGuard,
  type BiasGuard,
  type BiasGuardConfig,
  type BiasGuardRecord,
  type BiasGuardResult
} from "./bias-guard.js";

import {
  detectStall,
  proposeExploration,
  type EmbodiedProgressSignal,
  type EmbodiedExplorationProposal,
  type StallDetectorConfig
} from "./embodied-curiosity-loop.js";

import type { ComposableToolDescriptor } from "./tool-composition.js";
import type { BenchmarkTaskOutcome } from "./benchmark-learning-bridge.js";
import type { MemoryBackendItem } from "@omega/memory/machinery";
import type { AgentMemoryContext } from "./memory-layers.js"; import { episodesIn, recallForTurn } from "./turn-recall-query.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_EMBODIMENT_PROFILE_PROTOCOL =
  "omega-embodiment-profile/v0" as const;

// ---------------------------------------------------------------------------
// Turn context / outcome shapes
// ---------------------------------------------------------------------------

/**
 * Context supplied at the START of a turn (before the agent responds).
 * Used by `beforeTurn` to recall relevant memories and choose a processing path.
 */
export interface TurnContext {
  /**
   * Free-text query describing the current turn's intent. Used as the memory
   * recall query.
   */
  readonly query: string;
  /**
   * Dual-process routing signal for this turn (novelty, confidence, risk, etc.).
   * Required to get a routing decision from the dual-process router.
   */
  readonly signal: DualProcessSignal;
  /**
   * Maximum number of memory hits to surface in the recall addendum. Defaults to 5.
   */
  readonly recallK?: number;

  /**
   * Optional scoped memory identity for layered multi-agent memory. Ignored on the
   * default single-agent memory path. When `layeredMemory.enabled` is true, this
   * chooses which private scope participates in recall/remember for the turn.
   */
  readonly memoryScope?: AgentMemoryContext;
}

/**
 * Outcome supplied at the END of a turn (after the agent has acted).
 * Used by `afterTurn` to fan-out: write to memory, record tool usage, capture a lesson.
 */
export interface TurnOutcome {
  /**
   * The episode to remember (what was attempted + what happened).
   * If absent, the memory component is skipped for this turn.
   */
  readonly episode?: Omit<MemoryBackendItem, "id">;
  /**
   * Tool usage to record (MEMORY phase of the tool loop).
   * If absent, the tool component is skipped for this turn.
   */
  readonly toolOutcome?: {
    readonly toolId: string;
    readonly outcome: "success" | "failure";
    readonly latencyMs?: number;
  };
  /**
   * Benchmark task outcome to capture as a lesson (LEARNING phase).
   * If absent, the learning component is skipped for this turn.
   */
  readonly benchmarkOutcome?: BenchmarkTaskOutcome;
  /**
   * Injected sink for learning captures. When absent and `benchmarkOutcome` is provided,
   * an ephemeral `InMemoryEmbodiedLearningSink` is used (drop-safe, no persistence).
   */
  readonly learningSink?: EmbodiedLearningSink;

  /**
   * Progress signal for THIS turn, appended to the curiosity rolling buffer when `curiosity`
   * is enabled in profile options. If absent or `curiosity` is not configured, the curiosity
   * buffer is untouched. Does not break existing callers (optional field).
   */
  readonly progress?: EmbodiedProgressSignal;
}

// ---------------------------------------------------------------------------
// Result shapes
// ---------------------------------------------------------------------------

/** Result returned by `beforeTurn`. */
export interface BeforeTurnResult {
  readonly protocol: typeof OMEGA_EMBODIMENT_PROFILE_PROTOCOL;
  /**
   * Prompt addendum from the memory component (the top-k memories by activation).
   * Empty string when nothing relevant was found.
   */
  readonly recallAddendum: string;
  /**
   * Dual-process routing decision from the real router.
   * Always present: the router runs every turn regardless of memory hits.
   */
  readonly routingDecision: DualProcessRoutingDecision;
  /**
   * Exploratory subgoal proposal from the embodied-curiosity loop. Present ONLY when:
   *   1. `curiosity` was provided in `EmbodimentProfileOptions` (opt-in); AND
   *   2. `detectStall(recentSignals)` returns true for the rolling progress buffer; AND
   *   3. `proposeExploration` found at least one reducible-frontier subgoal.
   *
   * When not stalled or curiosity is disabled, this field is absent (exactOptionalPropertyTypes:
   * conditional spread — never `undefined`, simply missing).
   */
  readonly exploration?: EmbodiedExplorationProposal;
}

/** What each component captured in `afterTurn`. */
export interface AfterTurnResult {
  readonly protocol: typeof OMEGA_EMBODIMENT_PROFILE_PROTOCOL;
  /**
   * Whether a memory episode was written (or reinforced) for this turn.
   * Undefined when no `episode` was provided in the outcome.
   */
  readonly rememberId?: string;
  /**
   * Whether a tool outcome was recorded for this turn.
   * Undefined when no `toolOutcome` was provided in the outcome.
   */
  readonly toolRecorded?: boolean;
  /**
   * The outcome from the learning capture gate for this turn.
   * Undefined when no `benchmarkOutcome` was provided in the outcome.
   */
  readonly captureOutcome?: EmbodiedCaptureOutcome;
}

// ---------------------------------------------------------------------------
// Profile options
// ---------------------------------------------------------------------------

/**
 * Options for `createEmbodimentProfile`. Each component's options are passed unchanged to its
 * constructor. All are optional.
 */
export interface EmbodimentProfileOptions {
  /**
   * Turns the profile on. When absent or `false`, `createEmbodimentProfile` returns `undefined` and
   * does nothing else.
   *
   * @default false
   */
  readonly enabled?: boolean;

  /**
   * Options forwarded to `EmbodiedMemoryLoop`. Includes injected clock, similarity port,
   * consolidation thresholds, etc.
   */
  readonly memory?: EmbodiedMemoryLoopOptions;

  /**
   * A memory backend with a private scope per `TurnContext.memoryScope` plus a governed shared
   * scope. When absent, or when its `enabled` is not `true`, turns use the plain `EmbodiedMemoryLoop`.
   *
   * When on, `beforeTurn` and `afterTurn` go through `createEmbodiedLayeredMemory`.
   */
  readonly layeredMemory?: EmbodimentProfileLayeredMemoryOptions;

  /**
   * Initial tool descriptors seeded into the `EmbodiedToolLoop` at construction.
   */
  readonly initialTools?: readonly ComposableToolDescriptor[];

  /**
   * Options passed to `EmbodiedLearningLoop`, without `enabled`: the learning loop is on whenever
   * the profile is.
   */
  readonly learning?: Omit<EmbodiedLearningLoopOptions, "enabled">;

  /**
   * Policy overrides for the `DualProcessRouter`. Applied on top of the default policy.
   */
  readonly dualProcessPolicy?: DualProcessPolicy;

  /**
   * Config for the `BiasGuard`. Applied on top of the built-in defaults.
   */
  readonly biasGuardConfig?: BiasGuardConfig;

  /**
   * Turns on stall detection: the profile keeps a rolling record of progress (from
   * `TurnOutcome.progress` in `afterTurn`) and proposes an exploratory subgoal when progress stalls.
   * When absent, there is no stall detection and `beforeTurn` never returns `exploration`.
   */
  readonly curiosity?: StallDetectorConfig;
}

export interface EmbodimentProfileLayeredMemoryOptions
  extends EmbodiedLayeredMemoryOptions {
  /**
   * Turns the layered backend on. Any value other than `true` keeps the plain memory loop.
   *
   * @default false
   */
  readonly enabled?: boolean;

  /**
   * Scope used when a scoped-memory profile receives a turn without
   * `TurnContext.memoryScope`, and for direct promotion calls without a scope.
   */
  readonly defaultScope?: AgentMemoryContext;
}

// ---------------------------------------------------------------------------
// The profile surface
// ---------------------------------------------------------------------------

/** The assembled embodiment profile returned when `enabled` is true. */
export interface EmbodimentAgentProfile {
  readonly protocol: typeof OMEGA_EMBODIMENT_PROFILE_PROTOCOL;

  // --- Composed organs (direct access for advanced callers) ----------------

  /** The memory component. */
  readonly memory: EmbodiedMemoryLoop;
  /**
   * The scoped private/shared memory backend. Present only when
   * `layeredMemory.enabled` is true.
   */
  readonly layeredMemory?: EmbodiedLayeredMemory;
  /** The tool component. */
  readonly tools: EmbodiedToolLoop;
  /** The learning component (always enabled). */
  readonly learning: EmbodiedLearningLoop;
  /** The dual-process router. */
  readonly dualProcess: { route(signal: DualProcessSignal): DualProcessRoutingDecision };
  /** The bias guard. */
  readonly guard: BiasGuard;

  // --- Cohesive turn surface -----------------------------------------------

  /**
   * Run at the START of a turn: recall relevant memories from prior turns AND
   * get a dual-process routing recommendation for this turn.
   *
   * Delegates to:
   *   - `memory.recall(context.query, context.recallK ?? 5)` → recallAddendum
   *   - `dualProcess.route(context.signal)` → routingDecision
   */
  beforeTurn(context: TurnContext): Promise<BeforeTurnResult>;

  /**
   * Run at the END of a turn: fan out to the memory, tool and learning components.
   *
   * Delegates to (when the corresponding outcome field is present):
   *   - `memory.remember(outcome.episode)` → rememberId
   *   - `tools.recordToolOutcome(...)` → toolRecorded
   *   - `learning.captureOutcome(outcome.benchmarkOutcome, sink)` → captureOutcome
   */
  afterTurn(context: TurnContext, outcome: TurnOutcome): Promise<AfterTurnResult>;

  /**
   * Trigger CLS consolidation (episodic → semantic) through the memory component.
   * Reversible via the returned `snapshotId`. Delegates verbatim to
   * `memory.consolidateIfDue()`.
   */
  consolidateIfDue(): Promise<ConsolidateIfDueReceipt>;

  /**
   * Run the bias guard over any proposal (tool synthesis, improvement, etc.).
   * Returns a `BiasGuardResult` with flags, score, and a hold-back recommendation.
   * Delegates verbatim to `guard.evaluate(record)`.
   */
  debias(record: BiasGuardRecord): BiasGuardResult;

  /**
   * Govern a private memory's promotion into the shared scope. Present only when
   * `layeredMemory.enabled` is true.
   */
  promoteMemory?(
    lessonId: string,
    scope?: AgentMemoryContext
  ): Promise<EmbodiedPromoteReceipt>;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create the unified embodiment profile.
 *
 * @param options - Profile options. When `enabled` is absent or false, returns `undefined`
 *   (DEFAULT-OFF, zero side-effects, byte-identical no-op).
 * @returns `EmbodimentAgentProfile` when enabled, `undefined` otherwise.
 *
 * @example
 * ```ts
 * // DEFAULT-OFF: returns undefined, zero side-effects
 * const off = createEmbodimentProfile({});          // undefined
 * const off2 = createEmbodimentProfile({ enabled: false }); // undefined
 *
 * // Opt-in: full profile wired and ready
 * const profile = createEmbodimentProfile({ enabled: true });
 * if (profile) {
 *   const { recallAddendum, routingDecision } = await profile.beforeTurn({
 *     query: "what failed last time?",
 *     signal: { novelty: 0.3, confidence: 0.8, risk: "low" }
 *   });
 *   // ... agent responds ...
 *   await profile.afterTurn(context, { episode: { content: "attempted git push", ... } });
 * }
 * ```
 */
export function createEmbodimentProfile(
  options: EmbodimentProfileOptions
): EmbodimentAgentProfile | undefined {
  // DEFAULT-OFF: the most important invariant.
  if (options.enabled !== true) {
    return undefined;
  }

  // --- Wire the organs ------------------------------------------------------

  const memory = new EmbodiedMemoryLoop(options.memory ?? {});

  const layeredMemory =
    options.layeredMemory?.enabled === true
      ? createEmbodiedLayeredMemory(layeredMemoryOptionsFor(options))
      : undefined;
  const defaultLayeredMemoryScope = options.layeredMemory?.defaultScope;

  const tools: EmbodiedToolLoop = createEmbodiedToolLoop(options.initialTools ?? []);

  // The learning organ is always constructed with `enabled: true` when the profile
  // itself is enabled — the profile's own gate is the authoritative on/off switch.
  const learningOpts: EmbodiedLearningLoopOptions = {
    ...(options.learning ?? {}),
    enabled: true
  };
  const learning = new EmbodiedLearningLoop(learningOpts);

  const dualProcess = createDualProcessRouter(options.dualProcessPolicy ?? {});

  const guard = createBiasGuard(options.biasGuardConfig ?? {});

  // --- Curiosity rolling buffer (only allocated when curiosity is configured) -

  // Cap the buffer at 2× the stall window to keep memory bounded.
  const stallWindowSize = options.curiosity?.stallWindowTurns ?? 3;
  const maxBufferSize = stallWindowSize * 2;
  const progressBuffer: EmbodiedProgressSignal[] = [];

  // --- Cohesive turn surface ------------------------------------------------

  async function beforeTurn(context: TurnContext): Promise<BeforeTurnResult> {
    const k = context.recallK ?? 5;
    // Delegate verbatim to the real organ — no logic reimplemented here.
    const recallAddendum = await recallForTurn(context, episodesIn, () =>
      layeredMemory !== undefined
        ? layeredMemory.recall(context.query, scopeFor(context), k)
        : memory.recall(context.query, k));
    const routingDecision = dualProcess.route(context.signal);

    // Curiosity: propose an exploratory subgoal when stalled (DEFAULT-OFF).
    // The `exploration` field is absent (not `undefined`) when not stalled or not configured
    // (exactOptionalPropertyTypes: conditional spread, not `{ exploration: undefined }`).
    if (options.curiosity !== undefined && detectStall(progressBuffer, options.curiosity)) {
      const proposal = proposeExploration({ recentSignals: progressBuffer });
      return {
        protocol: OMEGA_EMBODIMENT_PROFILE_PROTOCOL,
        recallAddendum,
        routingDecision,
        exploration: proposal
      };
    }

    return {
      protocol: OMEGA_EMBODIMENT_PROFILE_PROTOCOL,
      recallAddendum,
      routingDecision
    };
  }

  async function afterTurn(
    context: TurnContext,
    outcome: TurnOutcome
  ): Promise<AfterTurnResult> {
    let rememberId: string | undefined;
    let toolRecorded: boolean | undefined;
    let captureOutcomeResult: EmbodiedCaptureOutcome | undefined;

    // Fan-out: each organ receives the call only when the corresponding field is present.

    // 1. Memory organ
    if (outcome.episode !== undefined) {
      const receipt =
        layeredMemory !== undefined
          ? await layeredMemory.remember(outcome.episode, scopeFor(context))
          : await memory.remember(outcome.episode);
      rememberId = receipt.id;
    }

    // 2. Tool organ (synchronous — recordToolOutcome is void)
    if (outcome.toolOutcome !== undefined) {
      const to = outcome.toolOutcome;
      if (to.latencyMs !== undefined) {
        tools.recordToolOutcome(to.toolId, to.outcome, to.latencyMs);
      } else {
        tools.recordToolOutcome(to.toolId, to.outcome);
      }
      toolRecorded = true;
    }

    // 3. Learning organ
    if (outcome.benchmarkOutcome !== undefined) {
      // Use the injected sink when present; fall back to an ephemeral in-memory sink.
      const sink: EmbodiedLearningSink =
        outcome.learningSink ?? new InMemoryEmbodiedLearningSink();
      captureOutcomeResult = await learning.captureOutcome(
        outcome.benchmarkOutcome,
        sink
      );
    }

    // 4. Curiosity rolling buffer (only when curiosity is configured and a signal is provided).
    if (options.curiosity !== undefined && outcome.progress !== undefined) {
      progressBuffer.push(outcome.progress);
      // Trim to bounded window (keep the most recent signals).
      if (progressBuffer.length > maxBufferSize) {
        progressBuffer.splice(0, progressBuffer.length - maxBufferSize);
      }
    }

    const result: AfterTurnResult = {
      protocol: OMEGA_EMBODIMENT_PROFILE_PROTOCOL,
      ...(rememberId !== undefined ? { rememberId } : {}),
      ...(toolRecorded !== undefined ? { toolRecorded } : {}),
      ...(captureOutcomeResult !== undefined ? { captureOutcome: captureOutcomeResult } : {})
    };

    return result;
  }

  async function consolidateIfDue(): Promise<ConsolidateIfDueReceipt> {
    // Delegate verbatim — reversibility lives in the memory organ.
    return memory.consolidateIfDue();
  }

  function debias(record: BiasGuardRecord): BiasGuardResult {
    // Delegate verbatim to the real guard organ.
    return guard.evaluate(record);
  }

  function scopeFor(context: TurnContext): AgentMemoryContext {
    return context.memoryScope ?? defaultLayeredMemoryScope ?? { agentId: "default" };
  }

  async function promoteMemory(
    lessonId: string,
    scope?: AgentMemoryContext
  ): Promise<EmbodiedPromoteReceipt> {
    if (layeredMemory === undefined) {
      throw new Error(
        "EmbodimentProfile: promoteMemory requires layeredMemory.enabled=true."
      );
    }
    return layeredMemory.promote(
      lessonId,
      scope ?? defaultLayeredMemoryScope ?? { agentId: "default" }
    );
  }

  // --- Assemble and return the profile -------------------------------------

  const profile: EmbodimentAgentProfile = {
    protocol: OMEGA_EMBODIMENT_PROFILE_PROTOCOL,
    memory,
    ...(layeredMemory !== undefined
      ? { layeredMemory, promoteMemory }
      : {}),
    tools,
    learning,
    dualProcess,
    guard,
    beforeTurn,
    afterTurn,
    consolidateIfDue,
    debias
  };

  return profile;
}

function layeredMemoryOptionsFor(
  options: EmbodimentProfileOptions
): EmbodiedLayeredMemoryOptions {
  const inheritedClock = options.memory?.now ?? options.memory?.lifecycle?.now;
  const inheritedBackend =
    options.layeredMemory?.backend ??
    options.memory?.lifecycle?.backend ??
    (inheritedClock !== undefined ? { now: inheritedClock } : undefined);

  return {
    ...(inheritedBackend !== undefined ? { backend: inheritedBackend } : {}),
    ...(options.layeredMemory?.promotionGate !== undefined
      ? { promotionGate: options.layeredMemory.promotionGate }
      : {})
  };
}

// ---------------------------------------------------------------------------
// Type guard
// ---------------------------------------------------------------------------

/** Type guard: true iff `value` is an `EmbodimentAgentProfile`. */
export function isEmbodimentAgentProfile(
  value: unknown
): value is EmbodimentAgentProfile {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)["protocol"] ===
      OMEGA_EMBODIMENT_PROFILE_PROTOCOL &&
    typeof (value as Record<string, unknown>)["beforeTurn"] === "function" &&
    typeof (value as Record<string, unknown>)["afterTurn"] === "function" &&
    typeof (value as Record<string, unknown>)["consolidateIfDue"] === "function" &&
    typeof (value as Record<string, unknown>)["debias"] === "function"
  );
}
