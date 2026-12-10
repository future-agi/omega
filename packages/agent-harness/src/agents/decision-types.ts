/**
 * Phase 4 types: durable approval decisions. A named session configured with `durableApprovals` can stop at
 * a pending approval (`status: "suspended"`), be resumed later, in another process, with one decision per
 * pending call, and never re-runs an effect whose outcome is unknown.
 */
import type { JsonObject, JsonValue } from "@omega/core";
import type { OmegaAgentAskPrompt } from "./ask.js";

// Keep the additive durable option with its public decision contract. types.ts re-exports this module.
declare module "./types.js" {
  interface CreateOmegaAgentOptions {
    /**
     * Default "suspend" when durableApprovals is true and delegation.subagents is set: a specialist's write suspends the
     * outer named session. "deny" restores the old behaviour (the specialist's write is denied without a callback, tools
     * run concurrently). Suspend runs tool turns serially.
     */
    readonly delegatedApprovals?: "suspend" | "deny";
  }
}

/** One write-class call of the suspended turn that waits for a decision. */
export interface OmegaAgentPendingRequest {
  readonly callId: string;
  readonly toolName: string;
  /** The exact arguments that run if this call is approved; a decision never edits them. */
  readonly arguments: JsonObject;
  readonly reason: string;
  /**
   * Present when the call asks a person a question (a tool declared with `ask`): the question and the schema the answer
   * must match. Answer it in `resume.answers` under this `callId`; it takes no boolean decision.
   */
  readonly ask?: OmegaAgentAskPrompt;
}

/**
 * The suspended turn: every write-class call still waiting, all decided together by one resume.
 * Earlier calls may already have completed; their journaled effects are not repeated.
 */
export interface OmegaAgentPendingApproval {
  /** Identifies this suspension; a resume naming any other id is refused. */
  readonly approvalId: string;
  readonly sessionId: string;
  readonly suspendedAt: string;
  /** The turn the decisions continue. */
  readonly turn: number;
  readonly requests: readonly OmegaAgentPendingRequest[];
  /** Which agent asked: "main", or the declared specialist (default with durableApprovals and delegation). */
  readonly agent: string;
}

/** Answer one suspension: `run({ sessionId, resume: { approvalId, decisions } })`. */
export interface OmegaAgentResume {
  readonly approvalId: string;
  /**
   * One decision per pending request, keyed by its `callId`: `true` approves that exact call once, `false`
   * denies it (the model then sees the denial). A missing or extra key refuses the resume before anything runs.
   */
  readonly decisions: Readonly<Record<string, boolean>>;
  /**
   * One JSON answer per pending ask request, keyed by its `callId`; it must match the request's schema and stay under
   * 64 KiB. An answer that does not is refused before anything runs, and the session stays suspended for a valid one.
   * Absent when no request asks.
   */
  readonly answers?: Readonly<Record<string, JsonValue>>;
}

/** What a host declares about an effect whose outcome is unknown, after inspecting the world. */
export type OmegaAgentReconciliationOutcome = "applied" | "not_applied" | "unknown";

/** Clear an interrupted session: every uncertain effect it names must be declared. Nothing is re-run. */
export interface OmegaAgentReconcileInput {
  /** The interrupted named session. */
  readonly sessionId: string;
  /** Optional configured model validation, retained for compatibility.
   * Reconciliation neither dispatches nor changes a model. */
  readonly model?: string;
  /** Keyed by the exact `uncommittedTools` labels of the interrupted session. */
  readonly outcomes: Readonly<Record<string, OmegaAgentReconciliationOutcome>>;
  /** Stops the wait for the session's lock; nothing is written after it fires. */
  readonly signal?: AbortSignal;
}

export interface OmegaAgentReconcileResult {
  readonly sessionId: string;
  readonly revision: number;
  /** The interrupted run that was reconciled. */
  readonly invocationId: string;
  readonly outcomes: Readonly<Record<string, OmegaAgentReconciliationOutcome>>;
  /** The session is idle again: the next run continues the committed conversation. */
  readonly execution: "idle";
}
