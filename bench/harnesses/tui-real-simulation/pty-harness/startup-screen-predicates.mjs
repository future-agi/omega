/**
 * The startup-screen predicates BOTH PTY runners decide keystrokes from.
 *
 * These used to be copy-pasted into `run-task.mjs` and `run-convo.mjs`. They drifted, and the drift
 * is not cosmetic — it decides whether a keystroke lands on a modal or in the composer. `run-task`
 * learned that the trust modal can paint "how much of this machine…" without ever printing the words
 * "trust check"; `run-convo` never learned it, so against that wording it did not recognise the modal,
 * sent the trust answer key anyway, and the TUI submitted a bare `r` to the model AS THE TASK. The
 * real prompt was then never typed, because the composer was busy working on `r`.
 *
 * A duplicated predicate is a defect that fixes itself in only one place. One definition, two callers.
 *
 * Every predicate here is pure over the RECOGNISED SCREEN TEXT, so the startup handshake can evaluate
 * exactly the screen it decided to act on rather than re-deriving a fresh tail between the decision
 * and the keystroke.
 */

/** The composer is painted (it may still be busy — see {@link startupBusyText}). */
export const composerReadyText = (s) => /type a task|What do you want to build/i.test(s);

/**
 * The agent is already working, so the harness owes the screen no keystroke.
 * `bfcl-live_multiple-210` painted `agent working · starting 3s`, received an `\r` anyway, and thereby
 * submitted the trust dialog's answer key to the model as the task.
 */
export const startupBusyText = (s) =>
  /agent working|working…|starting \d|esc to interrupt|Ctrl-C to interrupt/i.test(s);

/**
 * The agent's turn came back to rest: the idle composer is painted and nothing says `working…`.
 *
 * MUST be evaluated over the VIEWPORT, never `recent(buf)`. A redrawing TUI paints `working…`, then
 * the answer, then the idle footer, and the byte tail holds all three at once — so over scrollback
 * the `working…` clause is permanently true, the turn can never be observed to settle, and every
 * attempt burns its full wall clock before being recorded `no-meaningful-progress` (stall) or
 * `timeout`. That is not a model failure and not a stall; the answer was already on screen. Measured
 * on a real gpt-5.6-terra capture: the tail says ready ✓ / working… ✓ (never settles), the same
 * bytes through the emulator say ready ✓ / working… ✗ (settles).
 *
 * This is the same lesson `composerAvailableText` learned in `run-convo.mjs`. `run-task.mjs` — the
 * driver the corpus campaign actually runs — kept reading the tail until 2026-08-20.
 */
export const turnIdleAgainText = (s) =>
  /status=ready|cost=\$|type a task, or/i.test(s) && !/working…/.test(s);

/**
 * The workspace-trust modal. `how much of this machine` is load-bearing: the modal can render its
 * question without the literal words "trust check", and a missed match sends `r` into the composer.
 */
export const trustUpText = (s) => /trust check|run reduced|\[r\]|\[t\]|how much of this machine/i.test(s);

/** The first-run onboarding flow. */
export const onboardUpText = (s) =>
  /how do you want to start|quick setup|complete setup|connect a model/i.test(s);

/** A tool-approval prompt is waiting on a decision. */
/**
 * An approval overlay is up.
 *
 * The bracketed-letter hints (`[o] once`, `[d] deny`) this predicate was written against no longer
 * exist: bare letters stopped being decisions when `consent-gesture.ts` landed, and the overlay's
 * footer changes shape once the user has typed at it, so `select … enter confirm` matches only one
 * of its two states. A predicate that misses leaves the driver blind — the overlay simply sits there
 * until the task's wall-clock budget expires, which is what a live SWE-bench task did for 534s.
 *
 * The header and the deny gloss are the stable parts of the current overlay, in both its normal and
 * compact forms. The old alternatives are kept so an older build still matches.
 */
export const approvalUpText = (s) =>
  /\[o\] .*once|\[d\] deny|approve this|allow this|select .* enter confirm/i.test(s) ||
  /Omega wants to run this command|Approval required|don't run it \(Esc\)|esc deny/i.test(s);

/**
 * A PERSISTED grant is holding its second Enter.
 *
 * The product's consent contract (rule 8, `consent-gesture.ts`) says a grant that OUTLIVES the run —
 * `always`, and directory trust — is not committed by the same single Enter that runs a command once:
 * the first Enter ASKS, and only a second, aimed Enter commits. Every other key BACKS THE
 * CONFIRMATION OUT, so a driver that re-sends its navigation gesture at this screen can never leave
 * it: it cancels the pending confirmation, re-chooses, asks again, and burns the dialog budget.
 *
 * A harness that does not recognise this state therefore hangs at the trust ceremony forever, which
 * is `prompt-never-echoed` with `typed=false` and `tools=0` — the same symptom, and the same false
 * negative against the model, as the bare-`r` answer that preceded it.
 *
 * Matched on the notice the prompt paints, which is the product's own sentence, not a guess.
 */
export const consentConfirmPendingText = (s) =>
  /outlives this run|press enter again to confirm/i.test(s);

/** The composer is painted AND idle — the only state in which a prompt may be typed. */
export const composerAvailableText = (s) =>
  /type a task|What do you want to build|⏎ send · \/ commands/i.test(s) &&
  !/working…|agent working/i.test(s);

/**
 * Which overlay OWNS the keyboard, when one does.
 *
 * WHY THIS EXISTS. A prompt that never echoed has two completely different
 * causes and they were reported as one. Either the composer accepted the input
 * and the agent did nothing with it — a real failure — or an overlay was still
 * mounted, in which case the composer never saw the input and NOTHING WAS EVER
 * ASKED OF THE AGENT. Recording the second as `prompt-never-echoed` spends a
 * corpus slot AND files a false negative against the model.
 *
 * Measured on `goal10k` (2026-07-28): 8/8 attempts reported `prompt-never-echoed`
 * while the trust ceremony was still painted in every one of their captures.
 *
 * Returns undefined when the keyboard is free, so the caller keeps its existing
 * reason and nothing about the healthy path changes.
 */
export const blockingDialogText = (s) => {
  if (trustUpText(s)) return "trust";
  if (onboardUpText(s)) return "onboarding";
  if (approvalUpText(s)) return "approval";
  return undefined;
};
