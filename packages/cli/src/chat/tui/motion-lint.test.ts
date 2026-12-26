import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * W2-12 — the motion lint. motion.ts is meant to be the ONE place that owns an animation timer, so a
 * decorative `setInterval` / `setTimeout` must never reappear in an animation component that has been
 * routed through it. This test walks src/chat/tui and fails if a source file arms a raw timer unless
 * it is either motion.ts (the owner) OR on the ALLOWLIST below — which forces every FUTURE timer to be
 * a deliberate, reviewed choice (route it through motion.ts, or justify it here) instead of a silent
 * decorative-animation regression.
 *
 * There are many LEGITIMATE non-animation timers in the tree (heartbeat polls, OSC query timeouts,
 * retry backoff, a demo event pump) plus a few decorative animations this packet did not scope. Those
 * are allowlisted with a one-line reason so the lint stays precise (no false positives) while still
 * biting on anything new.
 */
const TUI_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Matches an ARMED timer call (`setInterval(` / `setTimeout(`), tolerant of whitespace before the paren. */
const TIMER_RE = /\bset(?:Interval|Timeout)\s*\(/;

/**
 * Files (relative to src/chat/tui) permitted to arm a raw timer, each with WHY. Two buckets:
 *
 *   Non-animation timers — genuinely not decorative motion:
 *     - App.tsx                     schedule-daemon heartbeat poll (5s)
 *     - entry.tsx                   managed health timeout + bounded terminal shutdown grace
 *     - live-controller.ts          backend polling / retry backoff / stream scheduling
 *     - managed-stream.ts            managed SSE reconnect backoff
 *     - mock-controller.ts          demo + test controller event pump (never ships to a real session)
 *     - terminal-background.ts      OSC-11 background-color query timeout (W2-11)
 *     - turn-retry.ts               retry backoff wait
 *
 *   Decorative animations NOT routed by W2-12 (motion routing was scoped to Shimmer / StatusBar /
 *   WorkingIndicator / the team board this packet — these are follow-up candidates):
 *     - components/ActivityLane.tsx      tool spinner + per-tool elapsed clock
 *     - components/Composer.tsx          composer cursor blink
 *     - components/StreamingAssistant.tsx blinking cursor + paced line-reveal cadence
 */
const TIMER_ALLOWLIST: readonly string[] = [
  "App.tsx",
  // Non-animation: how long a person waits for the lists of their own services (ANSWER_MS) after `/model <name>`. It must end with
  // motion off too, or a service that does not answer holds the question for the key back.
  "ask-own-services.ts",
  // Non-animation: asks a service that does not answer yet once more after a while (ASK_AGAIN_MS), so that its models come by
  // themselves; with motion off too.
  "components/OwnServiceScreen.tsx",
  // Non-animation: the search over an open question closes by itself when no key comes for a while (closesAfterMs), also with
  // motion off, or the question stays covered.
  "components/FindBar.tsx",
  // Non-animation: the offline slash-command bridge's time-out and "still running" notice
  // (TUI-BRIDGE-003) — a deadline on a boot that can hang, which must fire with motion off.
  "backend-bridge.ts",
  // Non-animation: the chat scrolls on while a mark is held at its edge, and the word that text was copied goes away again.
  // Both must also run with motion off.
  "chat-selection.ts",
  // Non-animation: one wake-up when the prompt cache expires, so the status bar's cold-cache warning shows on time.
  "cache-expiry-clock.ts",
  // Non-animation: what is typed and not sent is saved a quarter of a second later (SAVE_AFTER_MS), also with motion off.
  "composer-draft-store.ts",
  // Non-animation: a paste whose end never comes goes to the message after a pause (PASTE_PAUSE_MS). It must come with
  // motion off too, or the pasted text is lost.
  "components/BottomList.tsx",
  // Non-animation: a paste is over when nothing more of it comes; then it goes to the message box as one text.
  "components/ChoiceScreen.tsx",
  "picker-input.ts",
  "entry.tsx",
  // Non-animation: the last characters of an answer show after a short pause. It must fire with motion off too, or
  // they show only when the next words come.
  "error-safety.ts",
  // Non-animation: the steps of a chat are written down a quarter of a second later, and old copies are looked for two seconds after the
  // start. Both must go on with motion off too, or the last steps are missing on another day.
  "kept-steps.ts",
  "live-controller.ts",
  // Non-animation: one event-loop turn between two parts of the app's load, so waiting keys are read and drawn.
  // It must run with motion off too, or typed text shows late.
  "load-app.ts",
  "managed-stream.ts",
  "mock-controller.ts",
  // Non-animation: the running rows follow the work (every 0.4 s at most) and their clock (once a second, every ten
  // seconds with /access on). Both must go on with motion off, or the rows stand still while Omega works.
  "run-status.ts",
  // Non-animation: status frames with numbers only are shown together, once a second. The last one must
  // come with motion off too, or the bar below keeps old numbers.
  "status-frames.ts",
  "terminal-background.ts",
  // Non-animation: the rest between two writes of the saved chat (restAfterWrite in save-pace.ts). It must also end
  // with motion off, or the newest tool cards are not saved.
  "tool-output-artifacts.ts",
  // Non-animation: the newest lines of a running command are looked at twice a second at most, a line without an end once
  // nothing more comes, and a very long output is written down in pieces. All of it must go on with motion off, or a
  // prompt that waits for an answer is never shown.
  "whole-output.ts",
  // Non-animation: an Esc read together with the next key delivers that key after the Esc deadline
  // (COMPOSER_ALT_ENTER_MS), so it must fire with motion off or the typed key is lost.
  "terminal-input-guard.ts",
  // Non-animation: the Ctrl-Z suspend restores the TUI when the stop was dropped (an orphaned process
  // group), so the screen and raw mode come back with motion off too.
  "suspend-to-shell.ts",
  // Non-animation: the live society tree's rate limit. Its trailing flush forwards the newest tree
  // (a member that just started) and must fire with motion off, or the team stands there without its newest helper.
  "society-tree-throttle.ts",
  // Non-animation: the team board draws at most about eight times a second however many events come.
  "use-team-board.ts",
  // Non-animation: what happens in a team is collected for a moment and then written in one go.
  "team-log.ts",
  // Non-animation: the rate limit of the words about waiting requests. Forty refused calls are one update, which must also come with
  // motion off, or the screen says nothing about the wait.
  "society-retry-wait.ts",
  // Non-animation: the terminal title's rate limit (one write a second). Its trailing write carries the
  // newest title (a turn that just ended) and must fire with motion off, or the tab keeps a stale title.
  "terminal-title.ts",
  // Non-animation: the deadline on a turn's pre-model waits (@file reads, memory recall), which must
  // fire with motion off so a slow backend cannot hold the turn before the model is asked.
  "turn-await.ts",
  // Non-animation: how long a client that sends a prompt to an open chat has to prove that it is the user's own
  // (OPERATOR_PROOF_MS). The connection must also close with motion off.
  "operator-channel.ts",
  // Non-animation: counts the time in which the app was reading keys, for the prompts and for the trust card's
  // Enter. The motion clock ticks slower at reduced and off, which would refuse an Enter the person meant.
  "reading-clock.ts",
  "turn-retry.ts",
  // Non-animation: the question about a busy provider waits and tries again by itself when nobody touches it. It must
  // do so with motion off too, or an unattended goal run stands still.
  "components/AccessEndedCard.tsx",
  // Non-animation: when a card or menu was first drawn. It must run with motion off, or the card never takes a key.
  "use-shown-at.ts",
  // Non-animation: notices that the process stood still, so that a key typed while the chat was stopped does not trust
  // a folder. It must run with motion off too.
  "components/use-stops.ts",
  // Non-animation: looks for a sign-in finished in another window while the start screen is open, also with motion off.
  "use-found-logins.ts",
  // Non-animation: looks for a new version, and for a moment in which nobody types, to say so once. Also with motion off.
  "use-update-line.ts",
  // Non-animation: a digit or Enter in the login menu acts when nothing follows it (TYPING_PAUSE_MS), also with motion off.
  "components/AuthOverlay.tsx",
  // Non-animation: the sentence that an Enter did not send the message goes away after four seconds, also with motion off.
  "components/enter-again.tsx",
  // Non-animation: "Esc again clears it" goes away after four seconds, and with it what it promised, also with motion off.
  "esc-again.ts",
  // Non-animation: the question about a new folder waits two seconds for the list of what the folder brings, also with motion off.
  "use-directory-trust-inventory.ts",
  // Non-animation: how long a saved chat has been opening, in seconds, also with motion off.
  "fast-boot.tsx",
  "components/ActivityLane.tsx",
  "components/Composer.tsx",
  "components/StreamingAssistant.tsx",
  // Calm 35s idle footer tip rotation (self-disabled when motion === "off", isolated leaf component).
  "components/TipsBar.tsx",
  // The approval card's auto-deny deadline. A SECURITY timer, not an animation: it must fire even when
  // motion is off, which is exactly why it cannot ride the motion tick — and why it lives outside
  // ApprovalOverlay.tsx, which is motion-routed and must stay timer-free.
  "components/useApprovalAutoDeny.ts",
  // P0 — the bounded wait for the controller to acknowledge an approval decision. A liveness timer,
  // not an animation: without it a stalled controller left every key at the card dead.
  "useApprovalSubmission.ts",
  // P0 — the remote workspace aborts an approval-decision POST the server never answers. A network
  // deadline, not an animation.
  "workspace-controller.ts",
  // Coalesces stream deltas into one App render per frame. Not an animation: it must still flush when
  // motion is off (the same class as useApprovalAutoDeny), or a reduced-motion session would never
  // paint the streamed answer.
  "stream-event-batcher.ts",
  // Test-only fixture (never ships): a session store whose transcript writes are deliberately slow.
  "settle-fixture.test-helper.ts",
  // Test-only helpers of the live controller tests (never ship): providers and tools that are deliberately slow.
  "live-controller.test-helper.ts",
  // How long a key waits to be alone, and how long a "no" waits for a `u`: they decide what a key means.
  "consent-gesture.ts",
  "components/said-no.ts",
  // The same at the question about a folder: whether a "p" is alone, and whether the word of a stop still comes behind a key.
  "components/TrustPrompt.tsx",
  // Non-animation: the list of what runs is read again after a command of the answer has ended, also with motion off.
  "use-live-activity.ts",
];

/** The animation components this packet routed through motion.ts — they must stay raw-timer-free forever. */
const MOTION_ROUTED_COMPONENTS: readonly string[] = [
  "components/Shimmer.tsx",
  "components/StatusBar.tsx",
  "components/WorkingIndicator.tsx",
  "components/TeamBoard.tsx",
  "components/ApprovalOverlay.tsx",
];

/** Recursively collect non-test .ts/.tsx source files under `dir`, as paths relative to TUI_DIR. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...sourceFiles(abs));
      continue;
    }
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) {
      continue;
    }
    out.push(path.relative(TUI_DIR, abs));
  }
  return out;
}

function hasTimer(rel: string): boolean {
  return TIMER_RE.test(readFileSync(path.join(TUI_DIR, rel), "utf8"));
}

describe("motion lint (W2-12) — motion.ts is the single animation-timer owner", () => {
  const files = sourceFiles(TUI_DIR);

  it("every raw setInterval/setTimeout lives in motion.ts or an allowlisted (justified) file", () => {
    const offenders = files.filter(
      (rel) => rel !== "motion.ts" && !TIMER_ALLOWLIST.includes(rel) && hasTimer(rel),
    );
    expect(
      offenders,
      `New raw animation timer(s) found in src/chat/tui. Route the animation through motion.ts ` +
        `(subscribeMotion), or, if it is a non-animation timer, add the file to TIMER_ALLOWLIST in ` +
        `motion-lint.test.ts with a one-line reason:\n  ${offenders.join("\n  ")}`,
    ).toEqual([]);
  });

  it("the motion-routed animation components arm NO raw timer (they go through subscribeMotion)", () => {
    for (const rel of MOTION_ROUTED_COMPONENTS) {
      expect(hasTimer(rel), `${rel} must animate through motion.ts, not a raw setInterval/setTimeout`).toBe(false);
      // Guard against a future edit quietly hiding one of these by allowlisting it instead of fixing it.
      expect(TIMER_ALLOWLIST, `${rel} must never be allowlisted — it is routed through motion.ts`).not.toContain(rel);
    }
  });

  it("the allowlist has no rot — every entry still actually arms a timer", () => {
    for (const rel of TIMER_ALLOWLIST) {
      expect(hasTimer(rel), `${rel} is allowlisted but no longer arms a timer — drop it from TIMER_ALLOWLIST`).toBe(true);
    }
  });
});
