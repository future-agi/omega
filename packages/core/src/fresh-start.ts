/**
 * fresh-start.ts
 *
 * Protocol: omega-fresh-start/v0
 *
 * FRESH-START / INCUBATION — the computational "step away and come back".
 *
 * When the agent detects it is stuck (context rot, fixation loop, no progress),
 * it DROPS the polluted working context and re-approaches from a clean state
 * carrying only:
 *   - goal              the original objective
 *   - keyFacts          essential facts from the stuck attempt
 *   - lessonsLearned    what NOT to do again
 *   - frameShift        a deliberately DIFFERENT approach to try
 *   - sandboxId         the SAME persistent sandbox (files/state survive; only the
 *                       transcript is dropped)
 *   - attemptNumber     monotonic counter so the capped retry loop stays bounded
 *
 * BUILD STRATEGY:
 *   1. Deterministic skeleton via worker-transcript-compaction (key events preserved,
 *      artifact refs carried, history dropped).
 *   2. Model-synthesized parts (keyFacts / lessonsLearned / frameShift) via the
 *      INJECTED BriefSynthesizerPort.
 *   3. DEFAULT-OFF: no synthesizer port → structural-only brief from the compaction.
 *      Same inputs → same output (determinism via injected port).
 *
 * COMPOSED ORGANS (injected, NOT reimplemented):
 *   - createOmegaInteractiveWorkerTranscriptCompaction (worker-transcript-compaction.ts:110)
 *   - BriefSynthesizerPort.synthesize (brief-synthesizer-port.ts)
 */

import {
  createOmegaInteractiveWorkerTranscriptCompaction,
  type OmegaInteractiveWorkerTranscriptCompaction,
  type OmegaTranscriptTurnInput
} from "./worker-transcript-compaction.js";
import type { BriefSynthesizerPort } from "./brief-synthesizer-port.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_FRESH_START_PROTOCOL = "omega-fresh-start/v0" as const;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * The compressed brief carried into a fresh-start re-run.
 *
 * Invariants:
 *   - sandboxId MUST match the original run's sandbox (world state survives).
 *   - history is NOT carried — the transcript is dropped on purpose.
 *   - attemptNumber is monotonically incremented by the bounded retry loop.
 */
export interface FreshStartBrief {
  /** The agent's original goal — preserved verbatim. */
  readonly goal: string;
  /** Key facts the agent must know going into the fresh attempt. */
  readonly keyFacts: readonly string[];
  /** Lessons learned from the failed attempt — what NOT to repeat. */
  readonly lessonsLearned: readonly string[];
  /**
   * A deliberate frame-shift: a DIFFERENT approach than the one that got stuck.
   * The genuinely new bit — the model is asked to propose an alternative.
   */
  readonly frameShift: string;
  /**
   * The sandbox id of the PERSISTENT world (files / environment survive).
   * Carried so the fresh run reattaches to the same sandbox without re-cloning.
   */
  readonly sandboxId: string;
  /** Monotonic attempt counter. Starts at 1 for the first retry. */
  readonly attemptNumber: number;
}

/**
 * Input required by buildFreshStartBrief.
 * The caller assembles this from runtime locals when the monitor fires "freshStart".
 */
export interface BuildFreshStartBriefInput {
  /** The agent's current goal. */
  readonly goal: string;
  /** The persistent sandbox id (world state that should survive). */
  readonly sandboxId: string;
  /** How many fresh starts have already been attempted (0-based, +1 = this attempt). */
  readonly attemptNumber: number;
  /** The reason the monitor fired "freshStart" (passed to the synthesizer). */
  readonly stuckReason: string;
  /** Raw transcript turns to compact (the REAL history — will be dropped from the brief). */
  readonly turns: readonly OmegaTranscriptTurnInput[];
  /** Prior lessons recalled from memory (episodic/semantic), threaded into the brief. */
  readonly lessons: readonly string[];
  /** Optional session id for the compaction artifact. Defaults to a stable derived id. */
  readonly sessionId?: string;
  /** How many recent turns to keep verbatim in the compaction (default: 4). */
  readonly keepRecent?: number;
}

// ---------------------------------------------------------------------------
// buildFreshStartBrief
// ---------------------------------------------------------------------------

/**
 * Build a FreshStartBrief that seeds a clean re-run of a stuck run on the same sandbox.
 *
 * The brief is built in two steps:
 *   1. Compacting the transcript via the REAL deterministic component
 *      (createOmegaInteractiveWorkerTranscriptCompaction) — preserves key events
 *      and artifact refs; drops the raw turn bodies.
 *   2. Synthesizing keyFacts / lessonsLearned / frameShift via the INJECTED
 *      BriefSynthesizerPort (model-coupled). Default-OFF: no port → structural
 *      fallback from the compaction summary.
 *
 * DETERMINISM: given the same input + the same (mock) port → identical brief.
 * FAIL-SOFT: synthesizer errors produce a structural fallback, never throw.
 * DEFAULT-OFF: no ports → structural-only brief (compaction skeleton).
 * DROPS RAW HISTORY: the brief carries no message array — only compressed signals.
 *
 * @param input       The stuck-run context assembled by the caller.
 * @param synthPort   Optional BriefSynthesizerPort (model-coupled). Absent → structural-only.
 * @returns           A FreshStartBrief ready to seed a clean re-run on the same sandbox.
 */
export async function buildFreshStartBrief(
  input: BuildFreshStartBriefInput,
  synthPort?: BriefSynthesizerPort | undefined
): Promise<FreshStartBrief> {
  const sessionId =
    input.sessionId ?? `fresh-start-${input.sandboxId}-attempt-${input.attemptNumber}`;
  const keepRecent = input.keepRecent ?? 4;

  // 1. Deterministic compaction skeleton — key events preserved, raw turns dropped.
  const compaction = createOmegaInteractiveWorkerTranscriptCompaction({
    sessionId,
    turns: [...input.turns],
    keepRecent,
    at: new Date(0).toISOString() // stable for determinism in tests; caller can override via sessionId
  });

  // Build a compact summary string from the compaction for the synthesizer.
  const compactionSummary = buildCompactionSummary(compaction);

  // 2. Synthesize the model-coupled parts if a port is available.
  if (synthPort !== undefined) {
    try {
      const synthesized = await synthPort.synthesize({
        goal: input.goal,
        lessons: input.lessons,
        stuckReason: input.stuckReason,
        compactionSummary
      });

      return {
        goal: input.goal,
        keyFacts: synthesized.keyFacts,
        lessonsLearned: synthesized.lessonsLearned,
        frameShift: synthesized.frameShift,
        sandboxId: input.sandboxId,
        attemptNumber: input.attemptNumber
      };
    } catch {
      // Synthesizer threw — fall through to structural fallback below.
    }
  }

  // 3. Default-OFF / structural fallback: derive from the compaction + lessons.
  return buildStructuralBrief(input, compaction, compactionSummary);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a human-readable summary string from the compaction for the synthesizer
 * input. Includes key events (failures/blocks/artifact refs) from the rollup and
 * the most-recent retained turns.
 */
function buildCompactionSummary(
  compaction: OmegaInteractiveWorkerTranscriptCompaction
): string {
  const parts: string[] = [];

  // Rollup summary: key events preserved from the compacted (older) turns.
  if (compaction.rollup !== undefined) {
    const { keyEvents, preservedArtifactRefs, preservedEvidenceRefs } = compaction.rollup;
    if (keyEvents.length > 0) {
      parts.push(
        `Key events: ${keyEvents
          .map((e) => `[seq ${e.sequence}] ${e.kind}/${e.status}: ${e.contentSummary}`)
          .join("; ")}`
      );
    }
    if (preservedArtifactRefs.length > 0) {
      parts.push(`Artifact refs: ${preservedArtifactRefs.join(", ")}`);
    }
    if (preservedEvidenceRefs.length > 0) {
      parts.push(`Evidence refs: ${preservedEvidenceRefs.join(", ")}`);
    }
  }

  // Recent retained turns.
  if (compaction.retained.length > 0) {
    const recentSummaries = compaction.retained
      .map(
        (t) =>
          `[seq ${t.sequence}/${t.direction}/${t.status}] ${textStart(t.contentSummary, 200)}`
      )
      .join("; ");
    parts.push(`Recent turns: ${recentSummaries}`);
  }

  return parts.length > 0 ? parts.join("\n") : "(no transcript content)";
}

/**
 * Structural fallback brief: derives keyFacts from the compaction summary text
 * and lessons, without requiring a model port.
 */
function buildStructuralBrief(
  input: BuildFreshStartBriefInput,
  compaction: OmegaInteractiveWorkerTranscriptCompaction,
  compactionSummary: string
): FreshStartBrief {
  // Extract key facts from artifact refs + evidence refs (deterministic).
  const keyFacts: string[] = [`goal: ${input.goal}`];

  if (compaction.rollup !== undefined) {
    for (const ref of compaction.rollup.preservedArtifactRefs) {
      keyFacts.push(`artifact: ${ref}`);
    }
    for (const ref of compaction.rollup.preservedEvidenceRefs) {
      keyFacts.push(`evidence: ${ref}`);
    }
  }

  if (compactionSummary.length > 0 && compactionSummary !== "(no transcript content)") {
    // Include a condensed version of the compaction summary as a key fact.
    keyFacts.push(`transcript-summary: ${textStart(compactionSummary, 300)}`);
  }

  // Lessons from memory (up to 5 for the structural fallback).
  const lessonsLearned = input.lessons.slice(0, 5);

  return {
    goal: input.goal,
    keyFacts,
    lessonsLearned,
    frameShift: `retry: approach the goal differently — previous attempt stuck (${input.stuckReason})`,
    sandboxId: input.sandboxId,
    attemptNumber: input.attemptNumber
  };
}
import { textStart } from "./society-text-cut.js";
