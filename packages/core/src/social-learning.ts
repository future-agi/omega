import { createId, nowIso } from "./id.js";
import type { JsonObject } from "./types.js";

/**
 * Social-learning component (`omega-social-learning/v0`).
 *
 * Humans learn most by watching OTHERS succeed — imitation, culture, apprenticeship.
 * This module distills a TRANSFERABLE skill/memory candidate from another agent's (or a human's)
 * SUCCESSFUL trace on a task. The design contract:
 *
 * 1. FAIL-CLOSED on failure: only a successful peer trace (outcome "passed") yields a candidate.
 *    An unsuccessful or failed trace yields `undefined` — we never imitate failure.
 *
 * 2. PROPOSAL only — never auto-adopted. `distillFromPeerTrace` returns a candidate proposal;
 *    the caller decides whether to adopt it (behind a discernment gate). The candidate carries
 *    `status: "proposal"` to make this explicit.
 *
 * 3. PROVENANCE: every candidate carries `source: "imitation"`, the originating peer id, and the
 *    task descriptor so the learning lineage is always traceable.
 *
 * 4. DISCERNMENT gate (injected): the caller passes an optional `discernmentGate` predicate that
 *    inspects the candidate before the function returns it. A gate that returns `false` suppresses
 *    the candidate (fail-closed). Default = accept all proposals from successful traces.
 *
 * 5. Deterministic default extractor: the default `PatternExtractor` is a pure function of the
 *    trace — no randomness, no I/O. A model-based distiller can be injected by supplying a custom
 *    `distiller` option.
 *
 * Anti-forgetting and reversibility (same governance as self-learning):
 *   - A candidate carries a `confidence` score (default extractor = heuristic of tool-sequence
 *     length, outcome, and step density).
 *   - The `status: "proposal"` is the reversible early stage; promotion requires caller action.
 *   - All fields are read-only; the candidate is immutable after creation.
 */
export const OMEGA_SOCIAL_LEARNING_PROTOCOL = "omega-social-learning/v0" as const;

// ---------------------------------------------------------------------------
// Peer trace types
// ---------------------------------------------------------------------------

/** Outcome of the peer's run on the task — only "passed" traces are imitated. */
export type PeerTraceOutcome = "passed" | "failed" | "unknown";

/** A single action/tool step in the peer's trace. */
export interface PeerTraceStep {
  /** Sequential step number (1-based). */
  readonly step: number;
  /** The tool name the peer invoked, or a free-form action description. */
  readonly action: string;
  /** Optional brief description of what this step did. */
  readonly description?: string;
  /** Structured payload the peer passed (arguments, inputs). */
  readonly input?: JsonObject;
  /** Structured result the peer received (output). */
  readonly output?: JsonObject;
}

/**
 * A peer's trace on a task: the ordered steps they took + the outcome.
 * Only traces with `outcome: "passed"` are eligible for imitation (fail-closed).
 */
export interface PeerTrace {
  /** The agent (or human) whose trace this is. */
  readonly peerId: string;
  /** Human-readable label for the peer (optional, for audit). */
  readonly peerLabel?: string;
  /** The ordered sequence of actions/tool calls the peer took. */
  readonly steps: readonly PeerTraceStep[];
  /** The outcome of the peer's run. */
  readonly outcome: PeerTraceOutcome;
  /** Optional free-text note on why the trace succeeded (or failed). */
  readonly note?: string;
  /** When the trace was recorded (ISO-8601). */
  readonly recordedAt?: string;
  /** Additional structured metadata. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Task descriptor
// ---------------------------------------------------------------------------

/** The task on which the peer trace was recorded. */
export interface SocialLearningTaskDescriptor {
  /** Stable task id — used in provenance + dedup. */
  readonly taskId: string;
  /** Human-readable task name. */
  readonly taskName: string;
  /** Optional richer description of what the task required. */
  readonly description?: string;
  /** Capability tags (e.g. ["file_ops", "bash"]). */
  readonly tags?: readonly string[];
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Candidate skill/memory proposal
// ---------------------------------------------------------------------------

/**
 * Status of the distilled proposal. Always `"proposal"` from this module — adoption
 * is the caller's gated step.
 */
export type SocialLearningCandidateStatus = "proposal";

/**
 * Provenance for a socially-learned candidate. Carries the imitation lineage so the
 * caller can trace back to the exact peer and task.
 */
export interface SocialLearningProvenance {
  /** Always `"imitation"` for candidates distilled by this module. */
  readonly source: "imitation";
  /** The peer agent (or human) the pattern was imitated from. */
  readonly peerId: string;
  /** Human-readable peer label (when available). */
  readonly peerLabel?: string;
  /** The task the peer trace was recorded on. */
  readonly taskId: string;
  /** Human-readable task name. */
  readonly taskName: string;
  /** Protocol version this candidate was created by. */
  readonly protocol: typeof OMEGA_SOCIAL_LEARNING_PROTOCOL;
}

/**
 * A transferable skill/memory CANDIDATE distilled from a peer's successful trace.
 * This is a PROPOSAL — never auto-adopted. The caller passes it through a discernment
 * gate before adoption.
 */
export interface SocialLearningCandidate {
  /** Unique candidate id (prefix `slc_`). */
  readonly id: string;
  /** Always `"proposal"` — the caller promotes or discards. */
  readonly status: SocialLearningCandidateStatus;
  /** The reusable pattern extracted: the tool sequence / approach / key insight. */
  readonly pattern: string;
  /** A structured summary of the transferable skill (the step sequence + key actions). */
  readonly skillSummary: string;
  /** Confidence in the pattern's transferability [0, 1]. */
  readonly confidence: number;
  /** Provenance: imitation source, peer id, task. */
  readonly provenance: SocialLearningProvenance;
  /** Tags inherited from the task + the extracted pattern. */
  readonly tags: readonly string[];
  /** ISO-8601 timestamp this candidate was created. */
  readonly createdAt: string;
  /** Additional structured evidence (step digest, counts). */
  readonly evidence: JsonObject;
  /** Any extra metadata forwarded from the caller. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Distiller port (injected)
// ---------------------------------------------------------------------------

/**
 * A distiller extracts the transferable pattern from a peer trace + task.
 * The DEFAULT is the pure, deterministic `defaultPatternDistiller`.
 * A model-based distiller can be injected by passing `distiller` in the options.
 */
export interface SocialLearningDistiller {
  distill(trace: PeerTrace, task: SocialLearningTaskDescriptor): SocialLearningDistillResult;
}

/** The raw output of a distiller — combined into a full candidate by `distillFromPeerTrace`. */
export interface SocialLearningDistillResult {
  /** The reusable pattern (tool sequence / approach). */
  readonly pattern: string;
  /** Concise skill summary for the candidate's `skillSummary` field. */
  readonly skillSummary: string;
  /** Confidence score [0, 1] the distiller assigns. */
  readonly confidence: number;
  /** Additional structured evidence the distiller wants to attach. */
  readonly evidence?: JsonObject;
}

// ---------------------------------------------------------------------------
// Discernment gate (injected, optional)
// ---------------------------------------------------------------------------

/**
 * A discernment gate that the CALLER injects to screen the candidate before it is
 * returned. Return `true` to accept, `false` to suppress (fail-closed: suppression
 * means `distillFromPeerTrace` returns `undefined`).
 * Default: accept all proposals from successful traces.
 */
export type SocialLearningDiscernmentGate = (candidate: SocialLearningCandidate) => boolean;

// ---------------------------------------------------------------------------
// Main input / options
// ---------------------------------------------------------------------------

export interface DistillFromPeerTraceInput {
  /** The peer trace to learn from. */
  readonly trace: PeerTrace;
  /** The task the trace was recorded on. */
  readonly task: SocialLearningTaskDescriptor;
  /**
   * Optional injected distiller. Defaults to `defaultPatternDistiller` (pure/deterministic).
   * Inject a model-based distiller for richer pattern extraction.
   */
  readonly distiller?: SocialLearningDistiller;
  /**
   * Optional discernment gate. A gate that returns `false` suppresses the candidate.
   * Default: accept all proposals from successful traces.
   */
  readonly discernmentGate?: SocialLearningDiscernmentGate;
  /** Optional override for the candidate creation timestamp (ISO-8601). Defaults to `nowIso()`. */
  readonly at?: string;
  /** Additional metadata to attach to the candidate. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Default deterministic pattern extractor
// ---------------------------------------------------------------------------

/**
 * The default pure/deterministic pattern distiller.
 * Extracts the transferable pattern by:
 *   1. Reading the action sequence from the trace steps.
 *   2. Scoring confidence based on step density + trace length.
 *   3. Summarising the approach in a deterministic, reproducible string.
 *
 * This is the no-dependency, no-I/O baseline that keeps the module testable without a model.
 */
export const defaultPatternDistiller: SocialLearningDistiller = {
  distill(trace: PeerTrace, task: SocialLearningTaskDescriptor): SocialLearningDistillResult {
    const steps = [...trace.steps].sort((a, b) => a.step - b.step);
    const actionSequence = steps.map((s) => s.action).join(" → ");
    const stepCount = steps.length;

    // Heuristic confidence: longer sequences with more described steps score higher (max 0.9).
    const describedSteps = steps.filter((s) => Boolean(s.description)).length;
    const densityRatio = stepCount > 0 ? describedSteps / stepCount : 0;
    // Base = 0.55 (imitation floor), density bonus up to +0.35.
    const confidence = Math.min(0.9, 0.55 + densityRatio * 0.35);

    const pattern =
      stepCount > 0
        ? `Action sequence on "${task.taskName}": ${actionSequence}`
        : `No action steps recorded for "${task.taskName}"`;

    const skillSummary =
      `Peer "${trace.peerId}" succeeded on "${task.taskName}" using ${stepCount} step(s). ` +
      `Transferable approach: ${actionSequence || "(no steps)"}. ` +
      (trace.note ? `Peer note: ${trace.note}` : "");

    return {
      pattern,
      skillSummary: skillSummary.trim(),
      confidence,
      evidence: {
        stepCount,
        describedSteps,
        densityRatio,
        actionSequence,
        taskId: task.taskId,
        peerId: trace.peerId,
        outcome: trace.outcome
      }
    };
  }
};

// ---------------------------------------------------------------------------
// Core function: distillFromPeerTrace
// ---------------------------------------------------------------------------

/**
 * Distill a transferable skill/memory CANDIDATE from a peer's successful trace.
 *
 * FAIL-CLOSED contract:
 *   - If `trace.outcome` is NOT `"passed"`, returns `undefined` immediately — we never imitate failure.
 *   - If the caller's `discernmentGate` rejects the candidate, returns `undefined`.
 *   - Only a successful trace that passes the gate yields a candidate.
 *
 * The returned candidate carries:
 *   - `status: "proposal"` — never auto-adopted.
 *   - `provenance.source: "imitation"` + peer id + task.
 *   - The extracted `pattern` + `skillSummary` from the distiller.
 *   - A `confidence` score from the distiller.
 *
 * @param input - the peer trace, task descriptor, optional distiller + gate, optional `at` timestamp.
 * @returns the candidate proposal, or `undefined` when fail-closed (failure trace or gate rejection).
 */
export function distillFromPeerTrace(input: DistillFromPeerTraceInput): SocialLearningCandidate | undefined {
  const { trace, task, at, metadata } = input;

  // FAIL-CLOSED: only imitate success.
  if (trace.outcome !== "passed") {
    return undefined;
  }

  const distiller = input.distiller ?? defaultPatternDistiller;
  const distillResult = distiller.distill(trace, task);

  const provenance: SocialLearningProvenance = {
    source: "imitation",
    peerId: trace.peerId,
    ...(trace.peerLabel !== undefined ? { peerLabel: trace.peerLabel } : {}),
    taskId: task.taskId,
    taskName: task.taskName,
    protocol: OMEGA_SOCIAL_LEARNING_PROTOCOL
  };

  const tags: string[] = [
    "social-learning",
    "imitation",
    trace.peerId,
    task.taskId,
    ...(task.tags ?? [])
  ];

  const candidate: SocialLearningCandidate = {
    id: createId("slc"),
    status: "proposal",
    pattern: distillResult.pattern,
    skillSummary: distillResult.skillSummary,
    confidence: distillResult.confidence,
    provenance,
    tags,
    createdAt: at ?? nowIso(),
    evidence: distillResult.evidence ?? {},
    ...(metadata !== undefined ? { metadata } : {})
  };

  // Discernment gate: if the caller rejects the candidate, fail-closed.
  const gate = input.discernmentGate;
  if (gate !== undefined && !gate(candidate)) {
    return undefined;
  }

  return candidate;
}
