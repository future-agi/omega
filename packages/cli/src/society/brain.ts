/**
 * Phase D / D2 — the SHARED BRAIN facade (the seam the society talks to).
 *
 * The society needs only two things from "the brain": RECALL (what do we already know that helps this task?)
 * before solving, and CONTRIBUTE (write back what we verified) after. This file defines that stable contract
 * plus a real NO-OP implementation, with ZERO dependency on the underlying core stores — exactly the UI⇄agent
 * decoupling discipline used for `SocietyEvent`. The store-backed implementation (`createFileBrain`) binds the
 * real `BrainMemoryBackend` / `VerifiedTreeMemory` / forged-tool store / insights log to this facade and is the
 * ONLY place that imports them; everything else (recall wiring, contribute wiring, tests) depends on this seam.
 */

/** What the society asks the brain before solving. */
export interface BrainRecallQuery {
  /** The task / current request text. */
  readonly text: string;
  /** Max items per category (default left to the implementation). */
  readonly limit?: number;
  /** Where the request goes that gets the answer, and which insights may go along there (chat/words-of-chats.ts). */
  readonly goesTo?: string;
  /** What an earlier version wrote says no place: whether it may go along too. */
  readonly earlierToo?: boolean;
  readonly admits?: (learned: { readonly ranAt?: string; readonly sessionId?: string }, saved: boolean) => boolean;
}

/** A prior verified solution to a similar goal. */
export interface BrainVerifiedSolution {
  readonly goal: string;
  readonly artifact: string;
}

/** A decomposition that worked for a prior goal. */
export interface BrainDecomposition {
  readonly goal: string;
  readonly subtasks: readonly string[];
}

/** What the brain returns — relevant prior learnings to seed the charter/members. */
export interface BrainRecall {
  /** Distilled, human-readable learnings relevant to the task. */
  readonly insights: readonly string[];
  /** Verified solutions to similar goals. */
  readonly verifiedSolutions: readonly BrainVerifiedSolution[];
  /** Working decompositions for similar goals. */
  readonly decompositions: readonly BrainDecomposition[];
  /** Names of forged tools available in the brain (capabilities the society can reach for). */
  readonly toolNames: readonly string[];
}

/**
 * A result the society offers back to the brain after a turn. The contribute GATE is safety-critical because a
 * shared brain amplifies whatever is written across every terminal:
 *  - `executionVerified` (a tool/test actually ran and passed) → ground-truth `saveVerified`. DORMANT for a
 *    text-only chat society (no execution oracle); correct + tested for when execution-grounded work flows.
 *  - everything else is SELF-ASSESSED opinion → it may only land as an `insight` (a SOFT PRIOR), never as
 *    certified truth. This is the live chat path.
 */
export interface BrainContribution {
  readonly goal: string;
  readonly artifact: string;
  /** TRUE only when an execution oracle (tool/test) actually ran and passed → eligible for ground-truth store.
   *  A text-only chat turn is NEVER execution-verified (its `succeeded` is self-assessment, not execution). */
  readonly executionVerified: boolean;
  /** A distilled, reusable learning from this turn → stored as a self-assessed SOFT PRIOR (the live chat path). */
  readonly insight?: string;
  /** The decomposition that worked → persisted only on `executionVerified` (ground truth). */
  readonly decomposition?: readonly string[];
  /** Provenance — who/what produced this: one of {@link BRAIN_PROVENANCE_SOURCES}, a closed vocabulary (never secrets). */
  readonly provenance: { readonly sessionId?: string; /** Where the model was. */ readonly ranAt?: string; /** The folder of the chat ({@link BrainChat}). */ readonly folder?: string; readonly source: BrainProvenanceSource };
}

/** A chat as the brain knows it. `folder` is no path, only the same for the same folder. */
export interface BrainChat {
  readonly sessionId: string;
  readonly folder: string;
}

export interface BrainWriteResult {
  /** true = something was persisted; false = skipped (and `reason` says why). */
  readonly written: boolean;
  readonly reason?: string;
}

/** The two-method seam every brain (null or store-backed) implements. */
export interface SocietyBrain {
  /** Absolute brain directory (informational; the null brain reports its origin). */
  readonly dir: string;
  /** true = the machine-wide shared brain; false = a private/solo brain. */
  readonly shared: boolean;
  /** Query for relevant prior learnings. Never throws — recall failure degrades to empty, not a broken turn. */
  recall(query: BrainRecallQuery): Promise<BrainRecall>;
  /** Write back a result. Fail-closed: unverified contributions persist nothing. Never throws. */
  contribute(contribution: BrainContribution): Promise<BrainWriteResult>;
  /**
   * Takes out what was learned in a chat up to the time it was deleted, but not what a person had saved. `unclear` counts what
   * stays because it says no folder: a chat with a name such as `main` can be one of another folder.
   */
  forgetChat?(chat: BrainChat, deletedAt: string): Promise<{ readonly taken: number; readonly unclear: number }>;
  /** Takes out everything that has one of `facts` in its words, whoever learned it. Returns how much that was. */
  forgetFacts?(facts: readonly string[]): Promise<number>;
}

export const EMPTY_BRAIN_RECALL: BrainRecall = {
  insights: [],
  verifiedSolutions: [],
  decompositions: [],
  toolNames: [],
};

/** True when a recall carried nothing usable (lets callers skip seeding work cheaply). */
export function isEmptyRecall(recall: BrainRecall): boolean {
  return (
    recall.insights.length === 0 &&
    recall.verifiedSolutions.length === 0 &&
    recall.decompositions.length === 0 &&
    recall.toolNames.length === 0
  );
}

/**
 * A real no-op brain: recall is always empty, contribute always skips. This is the honest default when the brain
 * is disabled/unavailable (NOT a fake that pretends to learn) — the society runs exactly as it does today, and
 * the recall/contribute call sites stay uniform (no `if (brain)` scattered around).
 */
export function createNullBrain(reason = "brain disabled"): SocietyBrain {
  return {
    dir: "(none)",
    shared: false,
    async recall() {
      return EMPTY_BRAIN_RECALL;
    },
    async contribute() {
      return { written: false, reason };
    },
  };
}

/**
 * The only provenance a contribution may carry, the fixed
 * labels of the three callers (society/society-turn.ts, society/elastic-turn.ts, chat/memory-tools.ts). The brain refuses
 * any other value, so caller text never reaches the verified record's evidence field.
 */
export const BRAIN_PROVENANCE_SOURCES = ["society-chat", "elastic-society-chat", "assistant-remember-tool"] as const;
export type BrainProvenanceSource = (typeof BRAIN_PROVENANCE_SOURCES)[number];
