/**
 * context-effect-executor.ts
 *
 * Protocol: omega-context-effect-executor/v0
 *
 * The CONTEXT EFFECT EXECUTOR — the missing "autonomic controller" that turns
 * the advisory monitor's ContextDecision into REAL effects by composing the
 * already-built organs (EmbodiedMemoryLoop, BrainMemoryBackend) rather than
 * emitting a string literal.
 *
 * DESIGN:
 *   - Consumes a ContextDecision (from context-manager-monitor.ts).
 *   - For each action, delegates to the injected organ handles (NEVER reimplements).
 *   - All organ handles are INJECTED so tests can spy/mock with zero spend.
 *   - FAIL-SOFT: an organ error yields a safe receipt; never rethrows into the loop.
 *   - DEFAULT-OFF: no handles injected → structural no-op receipts; byte-identical run.
 *   - PURE orchestration: no I/O of its own; every side-effect is delegated.
 *
 * ACTIONS:
 *   "consolidate"  → call embodiment.consolidateIfDue() (CLS episodic→semantic),
 *                    optionally distill lessons via SemanticDistillerPort.distill,
 *                    return typed receipt {consolidated, snapshotId, promoted, demoted}.
 *   forgetting     → call brain.decay() (ACT-R power-law prune), reinforce used items,
 *                    return {prunedIds}.
 *   "freshStart"   → delegate to buildFreshStartBrief + return brief + request.
 *   "compact"/"continue" → no-op receipt (the working-memory assembler owns compaction).
 *
 * COMPOSED ORGANS (injected, NOT reimplemented):
 *   - EmbodiedMemoryLoop.consolidateIfDue (embodied-memory-loop.ts:300)
 *   - BrainMemoryBackend.decay (brain-memory.ts:595) + reinforce (brain-memory.ts:568)
 *   - SemanticDistillerPort.distill (semantic-distiller-port.ts)
 *   - buildFreshStartBrief (fresh-start.ts)
 */

import type { ContextDecision, ContextAction } from "./context-manager-monitor.js";
import type { ConsolidateIfDueReceipt } from "./embodied-memory-loop.js";
import type { SemanticDistillerPort, DistilledLesson } from "./semantic-distiller-port.js";
import { buildFreshStartBrief, type FreshStartBrief, type BuildFreshStartBriefInput } from "./fresh-start.js";
import type { BriefSynthesizerPort } from "./brief-synthesizer-port.js";
import type { OmegaInteractiveWorkerTranscriptCompaction } from "./worker-transcript-compaction.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL =
  "omega-context-effect-executor/v0" as const;

// ---------------------------------------------------------------------------
// Organ handle interfaces (injected — never constructed internally)
// ---------------------------------------------------------------------------

/**
 * Minimal handle to the EmbodiedMemoryLoop component.
 * Only the methods the executor needs; the full class satisfies this.
 */
export interface EmbodiedMemoryLoopHandle {
  consolidateIfDue(): Promise<ConsolidateIfDueReceipt>;
}

/**
 * Minimal handle to the BrainMemoryBackend component.
 * Only the methods needed for functional forgetting.
 */
export interface BrainMemoryHandle {
  decay(elapsedMs?: number): Promise<string[]>;
  reinforce(id: string): Promise<boolean>;
  associate(idA: string, idB: string, weight?: number): boolean;
}

// ---------------------------------------------------------------------------
// Input / Receipt types
// ---------------------------------------------------------------------------

/**
 * What the executor needs beyond the ContextDecision to perform forgetting.
 * The caller assembles this from runtime locals.
 */
export interface ForgettingInput {
  /** Items the agent USED this turn — these get reinforced (testing effect). */
  readonly usedIds: readonly string[];
  /**
   * Pairs of (supersededId, supersedingId) — the superseded item's strength
   * will be driven down via the 'supersedes' association after the decay run.
   */
  readonly supersededPairs?: ReadonlyArray<{ supersededId: string; supersedingId: string }>;
}

/** Typed receipt for a "consolidate" action. */
export interface ConsolidateReceipt {
  readonly protocol: typeof OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL;
  readonly action: "consolidate";
  /** True when consolidateIfDue was actually called (component was injected). */
  readonly consolidated: boolean;
  /** Snapshot id from the consolidation run, for rollback. */
  readonly snapshotId?: string | undefined;
  /** Number of episodic records promoted to semantic. */
  readonly promoted: number;
  /** Number of episodic records demoted. */
  readonly demoted: number;
  /** Distilled lessons produced by the SemanticDistillerPort, if injected. */
  readonly lessons: readonly DistilledLesson[];
  /** Error message if the component threw (fail-soft). */
  readonly error?: string | undefined;
}

/** Typed receipt for functional forgetting (ACT-R decay + prune). */
export interface ForgettingReceipt {
  readonly protocol: typeof OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL;
  readonly action: "forget";
  /** Ids pruned below strengthFloor by decay(). */
  readonly prunedIds: readonly string[];
  /** Error message if the component threw (fail-soft). */
  readonly error?: string | undefined;
}

/** Typed receipt for a "freshStart" action. */
export interface FreshStartReceipt {
  readonly protocol: typeof OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL;
  readonly action: "freshStart";
  /** The built compressed brief (drops raw history, carries sandbox + goal). */
  readonly brief: FreshStartBrief;
  /** Error message if brief building threw (fail-soft — brief is still minimal). */
  readonly error?: string | undefined;
}

/** Typed receipt for "compact" or "continue" (no-op — caller owns those effects). */
export interface NoOpReceipt {
  readonly protocol: typeof OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL;
  readonly action: "compact" | "continue" | "spawnSubAgent" | "escalate";
}

/** Union of all possible receipts. */
export type EffectReceipt =
  | ConsolidateReceipt
  | ForgettingReceipt
  | FreshStartReceipt
  | NoOpReceipt;

// ---------------------------------------------------------------------------
// ContextEffectExecutor
// ---------------------------------------------------------------------------

/**
 * The components that carry out the context monitor's decisions. Every field is optional; a decision
 * whose component is missing is recorded and does nothing.
 */
export interface ContextEffectExecutorHandles {
  /** The embodied memory loop whose `consolidateIfDue` runs on a consolidate decision. */
  readonly embodiment?: EmbodiedMemoryLoopHandle | undefined;
  /** The memory backend used for forgetting: used items are reinforced, and stale ones decay and are pruned. */
  readonly brain?: BrainMemoryHandle | undefined;
  /** Distils lessons from the episodes after a consolidation. */
  readonly distiller?: SemanticDistillerPort | undefined;
  /** Writes the brief a fresh start restarts from. */
  readonly briefSynthesizer?: BriefSynthesizerPort | undefined;
}

/**
 * The ContextEffectExecutor — pure orchestration layer that turns advisory
 * ContextDecisions into real component calls.
 *
 * CONSTRUCT once per run with the injected handles; call execute() each turn.
 * Fail-soft: component errors are caught and surfaced in receipt.error, never rethrown.
 */
export class ContextEffectExecutor {
  readonly protocol = OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL;

  private readonly embodiment: EmbodiedMemoryLoopHandle | undefined;
  private readonly brain: BrainMemoryHandle | undefined;
  private readonly distiller: SemanticDistillerPort | undefined;
  private readonly briefSynthesizer: BriefSynthesizerPort | undefined;

  constructor(handles: ContextEffectExecutorHandles = {}) {
    this.embodiment = handles.embodiment;
    this.brain = handles.brain;
    this.distiller = handles.distiller;
    this.briefSynthesizer = handles.briefSynthesizer;
  }

  /**
   * Execute the effect for the given decision.
   *
   * @param decision  Advisory decision from decideContextAction.
   * @param extras    Supplemental data required by specific actions.
   * @returns         A typed receipt describing what happened. Never throws.
   */
  async execute(
    decision: ContextDecision,
    extras?: {
      /** For "consolidate": episode list to distill (id+content pairs). */
      episodes?: { id: string; content: string }[];
      /** For "consolidate": the current agent goal (passed to distiller). */
      goal?: string;
      /** For forgetting: which items were used + which were superseded. */
      forgetting?: ForgettingInput;
      /** For "freshStart": the full input to buildFreshStartBrief. */
      freshStartInput?: BuildFreshStartBriefInput;
    }
  ): Promise<EffectReceipt> {
    const action = decision.action;

    switch (action) {
      case "consolidate":
        return this._consolidate(
          extras?.episodes ?? [],
          extras?.goal ?? ""
        );

      case "freshStart":
        return this._freshStart(extras?.freshStartInput);

      case "compact":
      case "continue":
      case "spawnSubAgent":
      case "escalate":
        // These are no-ops at the executor level — the caller or runtime owns them.
        return { protocol: OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL, action };

      default: {
        // Exhaustive fallback — TypeScript knows action is `never` here.
        const _exhaustive: never = action;
        return { protocol: OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL, action: "continue" };
      }
    }
  }

  /**
   * Apply functional ACT-R forgetting to the working set.
   * Called independently (not tied to a ContextDecision action) because decay
   * should run every turn regardless of the monitor's advisory outcome.
   *
   * @param input  Used ids to reinforce + superseded pairs to drive down.
   * @returns      ForgettingReceipt with pruned ids. Never throws.
   */
  async applyForgetting(input: ForgettingInput): Promise<ForgettingReceipt> {
    if (this.brain === undefined) {
      return {
        protocol: OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL,
        action: "forget",
        prunedIds: []
      };
    }
    try {
      // 1. Reinforce used items (testing effect — raises base-level / slows decay).
      for (const id of input.usedIds) {
        await this.brain.reinforce(id);
      }
      // 2. Wire supersedes associations so the superseded items' scores drop
      //    on the next retrieval (the association graph drives spreading activation
      //    AWAY from superseded entries — interferential forgetting, not age-based).
      if (input.supersededPairs !== undefined) {
        for (const { supersededId, supersedingId } of input.supersededPairs) {
          this.brain.associate(supersededId, supersedingId);
        }
      }
      // 3. ACT-R power-law decay — prune below strengthFloor.
      const prunedIds = await this.brain.decay();
      return {
        protocol: OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL,
        action: "forget",
        prunedIds
      };
    } catch (err) {
      return {
        protocol: OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL,
        action: "forget",
        prunedIds: [],
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Private action implementations
  // ---------------------------------------------------------------------------

  private async _consolidate(
    episodes: { id: string; content: string }[],
    goal: string
  ): Promise<ConsolidateReceipt> {
    if (this.embodiment === undefined) {
      // Default-OFF: no organ → no-op receipt.
      return {
        protocol: OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL,
        action: "consolidate",
        consolidated: false,
        promoted: 0,
        demoted: 0,
        lessons: []
      };
    }

    let snapshotId: string | undefined;
    let promoted = 0;
    let demoted = 0;
    let lessons: DistilledLesson[] = [];
    let error: string | undefined;

    try {
      // Call the REAL consolidation organ (CLS episodic→semantic).
      const receipt = await this.embodiment.consolidateIfDue();
      snapshotId = receipt.snapshotId;
      promoted = receipt.promotedSemanticCount;
      demoted = receipt.demotedEpisodicCount;

      // Optionally distill lessons via the SemanticDistillerPort.
      if (this.distiller !== undefined && episodes.length > 0) {
        try {
          lessons = await this.distiller.distill(episodes, goal);
        } catch (distillErr) {
          // Distillation failure is non-fatal — receipt still carries consolidation.
          error = distillErr instanceof Error ? distillErr.message : String(distillErr);
        }
      }
    } catch (consolidationErr) {
      error = consolidationErr instanceof Error
        ? consolidationErr.message
        : String(consolidationErr);
      return {
        protocol: OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL,
        action: "consolidate",
        consolidated: false,
        promoted: 0,
        demoted: 0,
        lessons: [],
        error
      };
    }

    return {
      protocol: OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL,
      action: "consolidate",
      consolidated: true,
      ...(snapshotId !== undefined ? { snapshotId } : {}),
      promoted,
      demoted,
      lessons,
      ...(error !== undefined ? { error } : {})
    };
  }

  private async _freshStart(
    freshStartInput: BuildFreshStartBriefInput | undefined
  ): Promise<FreshStartReceipt> {
    // Build a minimal fallback input when the caller omitted extras.
    const input: BuildFreshStartBriefInput = freshStartInput ?? {
      goal: "unknown goal",
      sandboxId: "unknown-sandbox",
      attemptNumber: 1,
      stuckReason: "no stuck reason provided",
      turns: [],
      lessons: []
    };

    try {
      const brief = await buildFreshStartBrief(
        input,
        this.briefSynthesizer
      );
      return {
        protocol: OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL,
        action: "freshStart",
        brief
      };
    } catch (err) {
      // Fail-soft: build a minimal structural brief.
      const minimalBrief: FreshStartBrief = {
        goal: input.goal,
        keyFacts: [`goal: ${input.goal}`],
        lessonsLearned: input.lessons.slice(0, 3),
        frameShift: "retry with a fresh context",
        sandboxId: input.sandboxId,
        attemptNumber: input.attemptNumber
      };
      return {
        protocol: OMEGA_CONTEXT_EFFECT_EXECUTOR_PROTOCOL,
        action: "freshStart",
        brief: minimalBrief,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }
}
