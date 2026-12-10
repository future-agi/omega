import { useEffect, type MutableRefObject } from "react";
import { approvalAutoDenyRemainingMs, approvalWaitMs } from "./ApprovalOverlay.js";

/**
 * The approval card's auto-deny deadline — a SECURITY timer, deliberately not an animation.
 *
 * It lives in its own file for a reason the lint enforces. `ApprovalOverlay.tsx` is a motion-routed
 * component: `motion-lint.test.ts` requires it to animate through `motion.ts` and forbids allowlisting
 * it, precisely so nobody hides a stray animation timer there. But this deadline must NOT ride the
 * motion tick: `now` only advances while `motion !== "off"`, and a security timeout has to fire
 * regardless of a cosmetic display setting. Both rules are right, and a file cannot satisfy both — so
 * the timer moved out to where it can be allowlisted honestly, and the overlay stays timer-free.
 *
 * Everything below is the behaviour the overlay used to own, unchanged:
 *
 * The deadline is computed from {@link approvalWaitMs}, so a card that already sat behind another in
 * the queue fires sooner on reveal — the operator's clock (and the risk of leaving the agent blocked)
 * has been running the whole time it was queued — but never within the reveal grace
 * (`APPROVAL_REVEAL_GRACE_MS`) of appearing: a card nobody has had a chance to read is not denied.
 *
 * It arms ONLY when deny (the safe outcome) is actually offered. `decideApproval` rejects a decision
 * outside `request.allowedDecisions` and would leave the card sitting with its timer already spent —
 * worse than no timeout — and firing any OTHER option unattended would mean auto-RUNNING the command,
 * exactly what a safety timeout must never do.
 *
 * Scope, stated plainly: it is armed only when the session opted into an unattended bound
 * (`timeoutMs` defined — see `approvalTimeoutFromEnv`); an interactive card waits for the person. And it
 * runs only while the card is mounted: a card held behind a secret prompt or the setup wizard (App.tsx
 * `approvalHeldBehind`) is not counting down, and on reveal it still gets the grace above even when its
 * deadline — measured from `requestedAt` — has already passed.
 */
export function useApprovalAutoDeny(input: {
  readonly timeoutMs?: number;
  readonly browserLoginTakeover: boolean;
  readonly canDeny: boolean;
  readonly requestId: string;
  readonly requestedAt: string | undefined;
  readonly mountAtRef: MutableRefObject<number>;
  readonly decisionPending: MutableRefObject<boolean>;
  readonly onDeny: () => void;
}): void {
  const { timeoutMs, browserLoginTakeover, canDeny, requestId, requestedAt, mountAtRef, decisionPending, onDeny } = input;
  useEffect(() => {
    if (timeoutMs === undefined || browserLoginTakeover || !canDeny) {
      return;
    }
    const armedAt = Date.now();
    const elapsedAtArm = approvalWaitMs(requestedAt, armedAt, mountAtRef.current);
    const remaining = approvalAutoDenyRemainingMs(elapsedAtArm, armedAt - mountAtRef.current, timeoutMs);
    const timer = setTimeout(() => {
      if (decisionPending.current) {
        return;
      }
      decisionPending.current = true;
      onDeny();
    }, remaining);
    return () => clearTimeout(timer);
    // Keyed on the request, like the overlay's reset effect, so a new card gets a fresh deadline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestId, timeoutMs, browserLoginTakeover, canDeny]);
}
