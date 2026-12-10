// Startup handshake policy for the PTY benchmark drive layer.
//
// DEFECT this addresses. Both drivers opened with the SAME fixed-iteration
// startup loop:
//
//     await sleep(TUI_SIM_STARTUP_WAIT_MS ?? 3500);
//     for (let i = 0; i < 12 && !done; i++) {
//       if (composerReady(buf) && !trustUp(buf) && !onboardUp(buf)) break;
//       if (trustUp(buf)) writeTerm("r");
//       else if (onboardUp(buf)) { writeTerm("1"); … }
//       else writeTerm("\r");          // <-- blind
//       await sleep(1800);
//     }
//
// The loop counts ITERATIONS, not evidence. When the child has painted nothing
// at all, every branch falls through to the blind `\r` and the whole 3 500 +
// 12 × 1 800 = 25 100 ms budget is spent typing into a terminal that does not
// exist yet. Three things then go wrong at once:
//
//   1. THE BUDGET IS GONE BEFORE THE TUI IS UP. The isolation receipt assert,
//      the prompt and the whole turn inherit whatever is left, which is nothing.
//   2. THE KEYSTROKES ARE NOT DISCARDED. A PTY buffers them; the TUI replays
//      them the instant it mounts. On the live campaign this submitted the trust
//      dialog's own answer key as a PROMPT: `bfcl-live_multiple-210` painted its
//      first frame at 21.9 s, the harness wrote `r` for the trust check, and the
//      next loop iteration's `\r` sent "r" to the model as the task.
//   3. THE FAILURE IS MISATTRIBUTED. All three attempts were recorded as
//      `isolation-not-activated` — a security-gate reason — when the actual fact
//      was "the TUI had not started yet".
//
// MEASURED on the live corpus-10k campaign (94 captures with an action log,
// `rawByteOffset` at each startup keystroke proves whether the child had emitted
// anything before we typed):
//
//     blind startup writes | attempts | outcome
//     ---------------------+----------+---------------------------
//     0                    |    88    | healthy
//     2-3                  |     3    | survived (first paint 7-9 s)
//     10-12                |     3    | ALL THREE isolation-not-activated
//
// The correlation is 1:1. Those three are `bfcl-live_simple-48` (the child
// emitted 26 bytes TOTAL — 12 echoes of our own `\r` plus `^C`),
// `bfcl-live_multiple-210` and one tau2-telecom attempt.
//
// FIX. A handshake gated on OBSERVED OUTPUT and bounded by a DEADLINE:
//   * send nothing at all until the child has painted (so an echo can never be
//     mistaken for a paint, and a slow start cannot be typed into);
//   * drive the known startup dialogs against the deadline, not an iteration
//     count, so a TUI that appears at 22 s still gets its full dialog budget;
//   * cap blind `\r` advances and stop as soon as they stop changing the screen,
//     because pressing enter at an unrecognised screen is how a keystroke
//     becomes a prompt;
//   * report WHICH of these ended the handshake, so a startup failure is
//     diagnosable instead of being laundered into another layer's reason.
//
// BORROWED DESIGN. kimi-code's readiness barriers are deadline-bounded polls on
// an observed signal that fail loudly when the signal never arrives — its
// `waitForFirstLoadBarrier` (packages/oauth/test/oauth-manager-multi-process)
// blocks on a peer's own readiness marker with a 10 s deadline rather than
// sleeping a guessed interval, and `waitForAvailableCommands`
// (packages/acp-adapter/test/session-slash) polls for the push it needs before
// sending the prompt that depends on it. This harness already had that shape in
// `waitForPromptEcho` — evidence + deadline — everywhere EXCEPT startup. The
// transient-vs-structural split and the "declare your budget to the layer that
// owns the kill timer" rule are the same ones docker-readiness.mjs and
// turn-budget.mjs already established here.
//
// Nothing in this file is benchmark-aware: no family, task id or category.

export const STARTUP_FIRST_PAINT_WAIT_ENV = "TUI_SIM_STARTUP_FIRST_PAINT_WAIT_MS";
export const STARTUP_DIALOG_BUDGET_ENV = "TUI_SIM_STARTUP_DIALOG_BUDGET_MS";
export const STARTUP_BLIND_ADVANCE_LIMIT_ENV = "TUI_SIM_STARTUP_BLIND_ADVANCES";
export const STARTUP_WAIT_ENV = "TUI_SIM_STARTUP_WAIT_MS";

// How long to wait for the child's FIRST byte before concluding it will never
// start. Measured first-paint on the live campaign: p50 3.5 s, worst SURVIVING
// attempt 21.9 s. 45 s is ~2× the observed tail, still bounded, and matches
// DEFAULT_ISOLATION_RECEIPT_WAIT_MS so the two startup waits are one number.
export const DEFAULT_FIRST_PAINT_WAIT_MS = 45_000;
// The dialog phase, measured FROM FIRST PAINT. The old loop allowed
// 12 × 1 800 = 21 600 ms of dialog handling; keep that, but spend it on a
// terminal that is actually painting.
export const DEFAULT_DIALOG_BUDGET_MS = 21_600;
// Interval between dialog decisions — unchanged from the loop this replaces, so
// a healthy startup behaves identically.
export const DEFAULT_DIALOG_STEP_MS = 1_800;
// The original settle floor before the first decision.
export const DEFAULT_STARTUP_WAIT_MS = 3_500;
// Blind `\r` presses at a screen we do not recognise. The old loop allowed 12.
// Each one is a potential prompt submission, so the ceiling is low and it stops
// early once the screen stops responding to them.
export const DEFAULT_BLIND_ADVANCE_LIMIT = 3;
// Poll interval while waiting for the first byte.
export const FIRST_PAINT_POLL_MS = 100;
// A TUI paints one frame in several writes. Deciding on the first chunk means
// deciding on half a screen — which is how a partially-painted trust dialog gets
// an `\r` instead of its answer key. Let the frame land before the first move.
export const FIRST_PAINT_SETTLE_MS = 600;
// How many times the SAME dialog key may be re-sent while the screen does not
// change. A dialog that ignores its own answer key is not going to start
// accepting it, and the remaining budget is better spent elsewhere.
export const DIALOG_REPEAT_LIMIT = 3;
// Room for the two interrupts, capture finalization and the action-log hash
// chain that every driver performs after the turn.
export const SHUTDOWN_ALLOWANCE_MS = 15_000;

// ── THE TRUST GESTURE ───────────────────────────────────────────────────────
//
// DEFECT. This handshake answered the first-run directory-trust ceremony with a
// bare `r` (for "run reduced"), because the overlay once bound bare letters to
// its two verbs. It does not any more, and has not since `consent-gesture.ts`
// landed in the product: a security prompt that decides on a letter decides on
// the user's SENTENCE, so letters were made inert and Enter was made to require
// a deliberate navigation gesture. Against the current overlay `r` is therefore
// not "the answer key that stopped working" — it is strictly WORSE than sending
// nothing:
//
//   1. the letter is handed back to the composer as TYPING, so it never decides;
//   2. typing at the prompt ARMS a barrier that makes Enter refuse to decide,
//      which only a navigation gesture can clear. The harness thereby disabled
//      the one key it would fall back to.
//
// MEASURED on the live corpus-10k campaign (2026-07-28, `goal10k`): 8 of 8
// graded attempts, every family, ended `prompt-never-echoed` with `typed=false`
// and `tools=0`. Their action logs are identical — `startup_first_paint` at
// ~2.1 s, five `pty_input` `r` keystrokes at the trust phase, of which only the
// FIRST changed the screen (`rawByteOffset` frozen at 24 289 for all four
// later ones), then `startup_dialog_stop reason=dialog-unresponsive`, then a
// Ctrl-V paste into a composer the overlay still owned, then the finish. The
// screen text proves the barrier armed: the overlay's footer changed from
// "enter confirm" to "↑/↓ or tab select (also re-enables enter) … your typing
// is kept for your next message" after the first `r`.
//
// FIX. Answer with the gesture the product DOCUMENTS, and prefer the one the
// harness can prove it meant. Navigation first, so the gesture also clears any
// barrier a previous keystroke armed; then Enter. Down-arrow is used rather
// than Tab because the overlay CLAMPS at the last option while Tab wraps — so
// repeating it is idempotent and cannot depend on how many options exist.
//
// Nothing here is benchmark-aware, and the decision is not assumed: the runners
// already assert `--trust-directory` on argv (the one input a repo, a prompt and
// the model cannot reach), and this default matches that assertion. Set
// `TUI_SIM_STARTUP_TRUST=reduced` to answer the safe way instead, which the
// overlay maps to Esc.
//
// ── THE SECOND ENTER (product commit e1325454, 2026-07-28 16:07) ────────────
//
// That fix was proven against the binary built at 10:30, and the product moved
// under it the same afternoon. `consent-gesture.ts` rule 8 now says a grant that
// OUTLIVES the run it was given in — `always`, and directory trust — is not
// committed by the Enter that chose it: the first Enter ASKS ("… is saved and
// outlives this run — press enter again to confirm"), and only a second, aimed
// Enter commits. Rule 6 makes the trap worse, not better: every key that is NOT
// that Enter backs the pending confirmation out, so a driver which simply
// re-sends this gesture cancels its own confirmation, re-chooses, asks again,
// and spends the whole dialog budget without ever leaving the ceremony —
// `prompt-never-echoed`, `typed=false`, `tools=0`, which reads as the model
// refusing to answer.
//
// The gesture is therefore driven by EVIDENCE rather than by a fixed count: the
// confirm is answered only when the prompt is observed asking for it
// (`consentConfirmPendingText`), so the same harness answers the old overlay,
// which never asks, and the new one, which does. Sending a second Enter
// unconditionally would type into the composer of every build that commits on
// the first.
//
// It was LATENT rather than live when found: `packages/cli/dist` was still the
// 10:30 build (`dist/chat/tui/consent-gesture.js` contains no `disarm`), so the
// nine `prompt-never-echoed` attempts in the campaign log are all pre-fix
// (12:00-12:50), not this. It would have fired on the next rebuild.
export const STARTUP_TRUST_DECISION_ENV = "TUI_SIM_STARTUP_TRUST";
export const TRUST_DECISIONS = Object.freeze(["trusted", "reduced"]);
export const DEFAULT_TRUST_DECISION = "trusted";
/** Down arrow: `move` toward the last option, clamped there rather than wrapping. */
export const TRUST_SELECT_KEY = "\u001b[B";
/** Enter: `commit` — honored only because we never typed at the prompt. */
export const TRUST_CONFIRM_KEY = "\r";
/** Esc: `cancel`, which every consent prompt maps to its own SAFE outcome. */
export const TRUST_CANCEL_KEY = "\u001b";
// Presses before the confirm. Two options ship today; the clamp makes an extra
// press free, and this survives an option being added without a harness change.
export const TRUST_SELECT_PRESSES = 3;
// Ink delivers ONE key per stdin chunk, so the gesture must arrive as separate
// writes. This gap keeps them separate without spending the dialog budget.
export const TRUST_KEY_GAP_MS = 120;

function envTrustDecision(env, name) {
  const raw = String(env?.[name] ?? "").trim().toLowerCase();
  return TRUST_DECISIONS.includes(raw) ? raw : undefined;
}

function envNumber(env, name) {
  const raw = env?.[name];
  if (raw === undefined || String(raw).trim().length === 0) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

export function resolveStartupHandshakePolicy(env = {}) {
  const firstPaintWaitMs = Math.max(0, envNumber(env, STARTUP_FIRST_PAINT_WAIT_ENV) ?? DEFAULT_FIRST_PAINT_WAIT_MS);
  const dialogBudgetMs = Math.max(0, envNumber(env, STARTUP_DIALOG_BUDGET_ENV) ?? DEFAULT_DIALOG_BUDGET_MS);
  const startupWaitMs = Math.max(0, envNumber(env, STARTUP_WAIT_ENV) ?? DEFAULT_STARTUP_WAIT_MS);
  const blindAdvanceLimit = Math.max(
    0,
    Math.floor(envNumber(env, STARTUP_BLIND_ADVANCE_LIMIT_ENV) ?? DEFAULT_BLIND_ADVANCE_LIMIT),
  );
  return {
    firstPaintWaitMs,
    dialogBudgetMs,
    dialogStepMs: DEFAULT_DIALOG_STEP_MS,
    startupWaitMs,
    blindAdvanceLimit,
    trustDecision: envTrustDecision(env, STARTUP_TRUST_DECISION_ENV) ?? DEFAULT_TRUST_DECISION,
  };
}

/**
 * The keystrokes that answer the directory-trust ceremony, in order.
 *
 * Exported and PURE so the gesture is a testable contract rather than a literal
 * buried in the drive loop: `reduced` is the prompt's own safe outcome and takes
 * one Esc; `trusted` costs a deliberate navigation gesture, exactly as the
 * product intends — and that gesture doubles as the ONLY thing that clears the
 * Enter barrier, so this sequence answers the prompt even when something has
 * already typed at it.
 */
export function trustGestureKeys(decision = DEFAULT_TRUST_DECISION, presses = TRUST_SELECT_PRESSES) {
  if (decision === "reduced") {
    return [{ data: TRUST_CANCEL_KEY, phase: "trust-cancel", key: "escape", decision }];
  }
  const keys = [];
  for (let press = 1; press <= Math.max(1, Math.floor(presses)); press += 1) {
    keys.push({ data: TRUST_SELECT_KEY, phase: "trust-select", key: "down", decision, press });
  }
  keys.push({ data: TRUST_CONFIRM_KEY, phase: "trust-confirm", key: "enter", decision });
  return keys;
}

/**
 * The startup cost a driver may incur BEFORE its first turn even begins, given
 * the policies it will actually run.
 *
 * WHY THIS IS EXPORTED. `batchOuterTimeoutMs` adds a flat
 * `BATCH_RUNNER_OVERHEAD_MS = 45_000` for "everything outside the turn". That
 * constant was a guess made when startup was a fixed 25 s loop. Once startup
 * waits on real evidence — up to `firstPaintWaitMs` for the TUI plus
 * `isolationReceiptWaitMs` for the sandbox receipt — a hard-coded overhead
 * becomes a second, WRONG opinion about the same budget, and the supervisor
 * SIGKILLs a runner that is behaving exactly as designed. Same defect
 * turn-budget.mjs closed between the ceiling and the kill timer, one layer up:
 * one policy, two consumers.
 */
export function startupOverheadBudgetMs(policy, receiptWaitMs = 0) {
  const first = Math.max(0, Number(policy?.firstPaintWaitMs ?? 0));
  const dialog = Math.max(0, Number(policy?.dialogBudgetMs ?? 0));
  const receipt = Math.max(0, Number(receiptWaitMs));
  return first + dialog + receipt + SHUTDOWN_ALLOWANCE_MS;
}

/**
 * The single decision the startup loop makes, as a pure function.
 *
 * `painted` is the load-bearing input: it is FALSE until the child has produced
 * output of its own, and while it is false the ONLY legal action is to keep
 * waiting. No branch may emit a keystroke into a terminal that has not painted.
 */
export function startupHandshakeAction({
  painted = false,
  composerReady = false,
  trustUp = false,
  onboardUp = false,
  busy = false,
  trustConfirmPending = false,
  blindAdvancesUsed = 0,
  screenChanged = true,
  repeatsOfSameAction = 0,
  policy,
} = {}) {
  if (!painted) return { action: "wait-first-paint" };
  if (composerReady && !trustUp && !onboardUp) return { action: "ready" };
  // A screen that says the agent is working needs no key from us, and pressing
  // enter at one is how `bfcl-live_multiple-210` submitted the trust dialog's
  // answer key to the model as its task. Dialogs still win — an approval can be
  // up WHILE the agent is working — but a blind advance never fires here.
  if (busy && !trustUp && !onboardUp) return { action: "wait-busy" };
  // A dialog key that has been answered several times against an unchanging
  // screen is not being consumed by a dialog. Stop, and let the composer checks
  // downstream decide — re-sending it until the budget is gone is how a stale
  // frame in the tail eats the whole startup allowance.
  if ((trustUp || onboardUp) && !screenChanged && repeatsOfSameAction >= DIALOG_REPEAT_LIMIT) {
    return { action: "stop", reason: "dialog-unresponsive" };
  }
  // Rule 8 of the product's consent contract: directory trust OUTLIVES the run it is granted in, so
  // the Enter that chose it only ASKS. It must be answered with a second, aimed Enter and nothing
  // else — every other key backs the pending confirmation out, so re-sending the navigation gesture
  // here re-chooses and re-asks forever. Checked BEFORE `trust` because the trust dialog is still
  // painted while its confirmation is pending, and AFTER the repeat guard so an Enter that changes
  // nothing still stops instead of looping.
  if (trustConfirmPending) return { action: "trust-confirm" };
  if (trustUp) return { action: "trust" };
  if (onboardUp) return { action: "onboarding" };
  const limit = Math.max(0, Number(policy?.blindAdvanceLimit ?? DEFAULT_BLIND_ADVANCE_LIMIT));
  if (blindAdvancesUsed >= limit) return { action: "stop", reason: "blind-advance-limit" };
  // An advance that did not change the screen will not change it a second time,
  // and every extra press is a chance to submit something as a prompt.
  if (blindAdvancesUsed > 0 && !screenChanged) return { action: "stop", reason: "screen-unchanged" };
  return { action: "advance" };
}

/**
 * Wait for the child's first byte.
 *
 * Called BEFORE any keystroke, so `producedBytes()` cannot be contaminated by
 * the terminal echoing our own input — a non-zero count is proof the child
 * itself wrote something.
 */
export async function waitForFirstPaint({
  producedBytes,
  policy,
  sleep,
  now = () => Date.now(),
  stopped = () => false,
  pollMs = FIRST_PAINT_POLL_MS,
} = {}) {
  const startedAt = now();
  const deadline = startedAt + Math.max(0, Number(policy?.firstPaintWaitMs ?? 0));
  while (!stopped()) {
    if (Number(producedBytes()) > 0) {
      return { painted: true, waitedMs: now() - startedAt };
    }
    if (now() >= deadline) break;
    await sleep(pollMs);
  }
  return { painted: Number(producedBytes()) > 0, waitedMs: now() - startedAt };
}

/**
 * Drive the startup dialogs to a ready composer.
 *
 * Every input goes through `send(key, meta)`; the caller owns the PTY and its
 * action log. `screen()` returns the current recognised tail. Returns the reason
 * the handshake ended, which the caller records verbatim.
 *
 *   "ready"                — composer is up, nothing is blocking it
 *   "dialog-budget"        — deadline reached with a dialog still up
 *   "blind-advance-limit"  — refused to keep pressing enter at an unknown screen
 *   "screen-unchanged"     — an advance had no effect, so stop pressing
 *   "stopped"              — the caller's stop condition fired (child exit, …)
 */
export async function driveStartupDialogs({
  policy,
  screen,
  isComposerReady,
  isTrustUp,
  isOnboardUp,
  isBusy = () => false,
  isConsentConfirmPending = () => false,
  send,
  sleep,
  now = () => Date.now(),
  stopped = () => false,
  record = () => {},
} = {}) {
  const startedAt = now();
  const deadline = startedAt + Math.max(0, Number(policy?.dialogBudgetMs ?? 0));
  const stepMs = Math.max(0, Number(policy?.dialogStepMs ?? DEFAULT_DIALOG_STEP_MS));
  let blindAdvancesUsed = 0;
  let previousScreen = screen();
  let steps = 0;
  let lastAction;
  let repeatsOfSameAction = 0;
  for (;;) {
    if (stopped()) return { reason: "stopped", blindAdvancesUsed, steps, waitedMs: now() - startedAt };
    const current = screen();
    const decision = startupHandshakeAction({
      painted: true,
      composerReady: isComposerReady(current),
      trustUp: isTrustUp(current),
      onboardUp: isOnboardUp(current),
      busy: isBusy(current),
      trustConfirmPending: isConsentConfirmPending(current),
      blindAdvancesUsed,
      screenChanged: current !== previousScreen,
      repeatsOfSameAction,
      policy,
    });
    repeatsOfSameAction = decision.action === lastAction && current === previousScreen
      ? repeatsOfSameAction + 1
      : 0;
    lastAction = decision.action;
    if (decision.action === "ready") {
      return { reason: "ready", blindAdvancesUsed, steps, waitedMs: now() - startedAt };
    }
    if (decision.action === "wait-busy") {
      if (now() >= deadline) {
        return { reason: "dialog-budget", blindAdvancesUsed, steps, waitedMs: now() - startedAt };
      }
      previousScreen = current;
      await sleep(stepMs);
      continue;
    }
    if (decision.action === "stop") {
      record({ type: "startup_dialog_stop", reason: decision.reason, blindAdvancesUsed, steps });
      return { reason: decision.reason, blindAdvancesUsed, steps, waitedMs: now() - startedAt };
    }
    if (now() >= deadline) {
      return { reason: "dialog-budget", blindAdvancesUsed, steps, waitedMs: now() - startedAt };
    }
    previousScreen = current;
    steps += 1;
    if (decision.action === "trust-confirm") {
      // The second Enter, and ONLY the second Enter. Sent bare rather than as part of the gesture
      // because any other key at this screen backs the pending confirmation out — including the
      // navigation keys that were needed to reach the option in the first place.
      send(TRUST_CONFIRM_KEY, { step: "startup", phase: "trust-confirm-persisted", key: "enter" });
    } else if (decision.action === "trust") {
      // ONE decision, several keystrokes: Ink delivers one key per stdin chunk,
      // so the navigation gesture and its confirm cannot share a write. This is
      // still a single dialog STEP — the repeat/budget accounting is unchanged.
      const gesture = trustGestureKeys(policy?.trustDecision ?? DEFAULT_TRUST_DECISION);
      for (let index = 0; index < gesture.length; index += 1) {
        const { data, ...meta } = gesture[index];
        send(data, { step: "startup", ...meta });
        if (index < gesture.length - 1) await sleep(TRUST_KEY_GAP_MS);
      }
    } else if (decision.action === "onboarding") {
      send("1", { step: "startup", phase: "onboarding-choice", key: "1" });
      await sleep(200);
      send("\r", { step: "startup", phase: "onboarding-submit", key: "enter" });
    } else {
      blindAdvancesUsed += 1;
      send("\r", { step: "startup", phase: "advance", key: "enter", blindAdvance: blindAdvancesUsed });
    }
    await sleep(stepMs);
  }
}

/**
 * The whole handshake: wait for paint, honour the settle floor, drive dialogs.
 *
 * `painted:false` is a distinct, nameable outcome. It must NOT be reported as an
 * isolation failure: the sandbox gate is unchanged and still authoritative, but
 * "the TUI never started" and "the TUI started and skipped its sandbox" are
 * different facts and only one of them is a security signal.
 */
export async function performStartupHandshake({
  policy,
  producedBytes,
  screen,
  isComposerReady,
  isTrustUp,
  isOnboardUp,
  isBusy,
  isConsentConfirmPending,
  send,
  sleep,
  now = () => Date.now(),
  stopped = () => false,
  record = () => {},
  spawnedAt,
} = {}) {
  const startedAt = spawnedAt ?? now();
  const paint = await waitForFirstPaint({ producedBytes, policy, sleep, now, stopped });
  record({
    type: "startup_first_paint",
    painted: paint.painted,
    waitedMs: paint.waitedMs,
    budgetMs: policy?.firstPaintWaitMs,
  });
  if (!paint.painted) {
    return { painted: false, reason: "never-painted", firstPaintMs: paint.waitedMs, blindAdvancesUsed: 0, steps: 0 };
  }
  // Preserve the historical settle floor measured from SPAWN, so a healthy
  // startup is timed exactly as before rather than being delayed by the gate,
  // and never decide on a half-painted frame: whichever of the two lands later
  // wins.
  const paintSettleAt = now() + FIRST_PAINT_SETTLE_MS;
  const floorAt = startedAt + Math.max(0, Number(policy?.startupWaitMs ?? 0));
  const settleRemainingMs = Math.max(paintSettleAt, floorAt) - now();
  if (settleRemainingMs > 0) await sleep(settleRemainingMs);
  const dialogs = await driveStartupDialogs({
    policy, screen, isComposerReady, isTrustUp, isOnboardUp, isBusy, isConsentConfirmPending,
    send, sleep, now, stopped, record,
  });
  record({
    type: "startup_handshake",
    painted: true,
    firstPaintMs: paint.waitedMs,
    reason: dialogs.reason,
    blindAdvances: dialogs.blindAdvancesUsed,
    steps: dialogs.steps,
    dialogMs: dialogs.waitedMs,
  });
  return {
    painted: true,
    reason: dialogs.reason,
    firstPaintMs: paint.waitedMs,
    blindAdvancesUsed: dialogs.blindAdvancesUsed,
    steps: dialogs.steps,
  };
}
