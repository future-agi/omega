import { buildK1Display, createK1Identity, k1OriginalRedactions,
  type K1SemanticIdentity, type K1DisplayEnvelope } from "../decision-surface-envelope.js";
import { useRef, useState } from "react";
import type { TuiApprovalDecision, TuiApprovalDenyCause, TuiApprovalRequest } from "./types.js";

/**
 * P0 — an approval decision that is never acknowledged must not freeze the keyboard.
 *
 * The card submits a decision through `controller.resolveApproval`, and while that is in flight every
 * key at the card is inert (so nothing can decide twice). Nothing bounded the wait: the remote
 * workspace controller POSTs with no signal and no timeout, so a server that stalls left the card
 * reading "Submitting once..." forever, with Esc and Ctrl-C dead too (the app runs `exitOnCtrlC:false`
 * and the global handler stands down while an overlay owns input). Measured with a never-settling
 * `resolveApproval`: after Esc and Ctrl-C ×2 the card still read "Submitting once...".
 *
 * So a submission is RELEASED — the card becomes answerable again under the existing failure copy
 * ("Choose again to retry") — when the controller has not answered within
 * {@link APPROVAL_SUBMIT_TIMEOUT_MS}, or at once when the user presses Esc. A release invalidates the
 * attempt it released: a late rejection from it can never overwrite what the user did next. A late
 * SUCCESS still settles the card, because the decision it carried did land.
 *
 * Owning this in a hook keeps the timer out of `App.tsx`'s render body and out of the motion-routed
 * overlay (see `motion-lint.test.ts`, which allowlists this file as a liveness timer).
 */

/** How long a decision may go unacknowledged before the card is handed back to the user. */
export const APPROVAL_SUBMIT_TIMEOUT_MS = 15_000;

export interface ApprovalSubmissionState {
  readonly id: string;
  readonly decision: TuiApprovalDecision;
  readonly submitting: boolean;
  readonly error?: string;
  readonly errorIdentity?: K1SemanticIdentity;
  readonly errorDisplay?: K1DisplayEnvelope;
}

export interface ApprovalSubmissionInput {
  readonly resolveApproval: (id: string, decision: TuiApprovalDecision, cause?: TuiApprovalDenyCause, words?: string) => void | Promise<void>;
  /** The controller acknowledged: drop the card. */
  readonly onResolved: (id: string) => void;
  /** Test seam; defaults to {@link APPROVAL_SUBMIT_TIMEOUT_MS}. */
  readonly submitTimeoutMs?: number;
}

export interface ApprovalSubmission {
  /** The latest submission record (callers match it against the visible card's id). */
  readonly state: ApprovalSubmissionState | undefined;
  /**
   * Submit `decision` for `request` (refused, visibly, when the request does not offer it). `cause` —
   * a deny the person did not choose (Ctrl-C at the card, the auto-deny timer); passed through. `words`: what the person
   * wrote in place of a yes.
   */
  readonly decide: (request: TuiApprovalRequest, decision: TuiApprovalDecision, cause?: TuiApprovalDenyCause, words?: string) => void;
  /** Stop waiting for `id`'s in-flight decision and hand the card back with `reason`. */
  readonly release: (id: string, reason: string) => void;
  /** Forget any record for `id` (it was resolved elsewhere, or dismissed). */
  readonly clear: (id: string) => void;
  /** True while a decision for `id` is awaiting acknowledgement. */
  readonly inFlight: (id: string) => boolean;
}

/** The failure copy for a release; the overlay prefixes "Submission failed:" and appends the retry hint. */
export function approvalReleaseReason(decision: TuiApprovalDecision, cause: "timeout" | "user", timeoutMs: number): string {
  const what = `“${decision}” was not acknowledged`;
  return cause === "timeout"
    ? `${what} within ${Math.max(1, Math.round(timeoutMs / 1000))}s (it may still land).`
    : `you stopped waiting — ${what} (it may still land).`;
}

export function useApprovalSubmission(input: ApprovalSubmissionInput): ApprovalSubmission {
  const inputRef = useRef(input);
  inputRef.current = input;
  const [state, setState] = useState<ApprovalSubmissionState | undefined>(undefined);
  /** Ids with a decision in flight — a ref, because two Enters can land inside one commit. */
  const inFlightRef = useRef(new Set<string>());
  /** Per-id attempt counter: a settle whose attempt is no longer current speaks only for success. */
  const attemptRef = useRef(new Map<string, number>());

  const bump = (id: string): number => {
    const next = (attemptRef.current.get(id) ?? 0) + 1;
    attemptRef.current.set(id, next);
    return next;
  };

  const release = (id: string, reason: string): void => {
    if (!inFlightRef.current.has(id)) {
      return;
    }
    bump(id); // the released attempt can no longer write an error over the user's next move
    inFlightRef.current.delete(id);
    setState((current) => current?.id === id && current.submitting
      ? { id, decision: current.decision, submitting: false, error: reason }
      : current);
  };

  const decide = (request: TuiApprovalRequest, decision: TuiApprovalDecision, cause?: TuiApprovalDenyCause, words?: string): void => {
    if (request.allowedDecisions !== undefined && !request.allowedDecisions.includes(decision)) {
      setState({ id: request.id, decision, submitting: false, error: `The ${decision} decision is not supported for this approval.` });
      return;
    }
    if (inFlightRef.current.has(request.id)) {
      return;
    }
    inFlightRef.current.add(request.id);
    const attempt = bump(request.id);
    const isCurrent = (): boolean => attemptRef.current.get(request.id) === attempt;
    setState({ id: request.id, decision, submitting: true });
    const timeoutMs = inputRef.current.submitTimeoutMs ?? APPROVAL_SUBMIT_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (isCurrent()) {
        release(request.id, approvalReleaseReason(decision, "timeout", timeoutMs));
      }
    }, timeoutMs);
    void (async () => {
      try {
        await (words !== undefined
          ? inputRef.current.resolveApproval(request.id, decision, cause, words)
          : cause !== undefined
          ? inputRef.current.resolveApproval(request.id, decision, cause)
          : inputRef.current.resolveApproval(request.id, decision));
        // Even a released attempt settles the card here: the decision it carried was accepted.
        inputRef.current.onResolved(request.id);
        setState((current) => current?.id === request.id ? undefined : current);
      } catch (error) {
        if (isCurrent()) {
          const message = error instanceof Error ? error.message : String(error);
          const pair = submissionErrorDisplay(request.id, attempt, message);
          setState((current) => current?.id === request.id ? { id: request.id, decision, submitting: false, error: message, ...pair } : current);
        }
      } finally {
        clearTimeout(timer);
        if (isCurrent()) {
          inFlightRef.current.delete(request.id);
        }
      }
    })();
  };

  const clear = (id: string): void => {
    setState((current) => current?.id === id ? undefined : current);
  };

  return {
    state,
    decide,
    release,
    clear,
    inFlight: (id) => inFlightRef.current.has(id)
  };
}

/** Full current-attempt error custody, independent of the unchanged raw lifecycle. */
function submissionErrorDisplay(id: string, attempt: number, message: string):
  Pick<ApprovalSubmissionState, "errorIdentity" | "errorDisplay"> {
  try {
    const errorIdentity = createK1Identity({ id, attempt, message }, "tool", "local");
    const span = { fieldId: "f0", sourceStart: 0, sourceEnd: message.length };
    const errorDisplay = buildK1Display(errorIdentity, {
      fields: [{ fieldId: "f0", original: message, source: { kind: "original", path: ["message"] }, role: "text" }],
      sections: [{ slot: "error", lines: [{ lineId: "error", tone: "note", parts: [{ kind: "field", encoding: "text", ...span }] }] }],
      required: [{ requirementId: "error", lineIds: ["error"], spans: [span] }],
      byteDomains: [], inheritedHidden: false, problems: []
    }, k1OriginalRedactions);
    return { errorIdentity, errorDisplay };
  } catch {
    // Missing custody is non-permitting. Never replace the raw error, invent
    // display text, or disrupt release/retry when identity budgets are exceeded.
    return {};
  }
}
