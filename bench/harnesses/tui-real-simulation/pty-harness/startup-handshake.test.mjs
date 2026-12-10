// Unit regression for the startup handshake policy.
//
// The defect: the drivers' startup loop counted ITERATIONS, so when the child
// had painted nothing every branch fell through to a blind `\r` and the whole
// 25 s budget was spent typing into a terminal that did not exist. Measured on
// the live corpus-10k campaign: 3 attempts wrote 10-12 blind keystrokes and ALL
// THREE were then recorded as `isolation-not-activated`; the other 91 attempts
// wrote 0-3 and none was.

import { strict as assert } from "node:assert";
import test from "node:test";
import { consentConfirmPendingText } from "./startup-screen-predicates.mjs";
import {
  DEFAULT_BLIND_ADVANCE_LIMIT,
  DEFAULT_FIRST_PAINT_WAIT_MS,
  DEFAULT_TRUST_DECISION,
  SHUTDOWN_ALLOWANCE_MS,
  STARTUP_BLIND_ADVANCE_LIMIT_ENV,
  STARTUP_DIALOG_BUDGET_ENV,
  STARTUP_FIRST_PAINT_WAIT_ENV,
  STARTUP_TRUST_DECISION_ENV,
  TRUST_CANCEL_KEY,
  TRUST_CONFIRM_KEY,
  TRUST_SELECT_KEY,
  driveStartupDialogs,
  performStartupHandshake,
  resolveStartupHandshakePolicy,
  startupHandshakeAction,
  startupOverheadBudgetMs,
  trustGestureKeys,
  waitForFirstPaint,
} from "./startup-handshake.mjs";

const policy = resolveStartupHandshakePolicy({});
/** Keystrokes one trust answer costs, so bounds stay expressed per DIALOG STEP. */
const TRUST_GESTURE_WRITES = trustGestureKeys(DEFAULT_TRUST_DECISION).length;

test("nothing may be typed into a terminal that has not painted", () => {
  for (const screenState of [
    { composerReady: false, trustUp: false, onboardUp: false },
    { composerReady: false, trustUp: true, onboardUp: false },
    { composerReady: false, trustUp: false, onboardUp: true },
    { composerReady: true, trustUp: false, onboardUp: false },
  ]) {
    const decision = startupHandshakeAction({ painted: false, ...screenState, policy });
    assert.equal(decision.action, "wait-first-paint", JSON.stringify(screenState));
  }
});

test("a painted screen still routes trust and onboarding exactly as before", () => {
  assert.equal(startupHandshakeAction({ painted: true, trustUp: true, policy }).action, "trust");
  assert.equal(startupHandshakeAction({ painted: true, onboardUp: true, policy }).action, "onboarding");
  assert.equal(startupHandshakeAction({ painted: true, composerReady: true, policy }).action, "ready");
  // A composer behind a dialog is not ready — the dialog wins.
  assert.equal(startupHandshakeAction({ painted: true, composerReady: true, trustUp: true, policy }).action, "trust");
});

test("blind advances are capped, and stop as soon as one stops changing the screen", () => {
  assert.equal(startupHandshakeAction({ painted: true, blindAdvancesUsed: 0, policy }).action, "advance");
  const capped = startupHandshakeAction({ painted: true, blindAdvancesUsed: DEFAULT_BLIND_ADVANCE_LIMIT, policy });
  assert.equal(capped.action, "stop");
  assert.equal(capped.reason, "blind-advance-limit");
  const stale = startupHandshakeAction({ painted: true, blindAdvancesUsed: 1, screenChanged: false, policy });
  assert.equal(stale.action, "stop");
  assert.equal(stale.reason, "screen-unchanged");
});

test("regression: bfcl-live_multiple-210 — 10 blind writes are no longer reachable", () => {
  // The live capture: the child emitted nothing for 21.9 s while the driver
  // wrote `\r` ten times, then `r` at the trust dialog, then one more `\r` that
  // submitted "r" to the model as the task.
  let blind = 0;
  for (let i = 0; i < 12; i += 1) {
    const decision = startupHandshakeAction({ painted: false, blindAdvancesUsed: blind, policy });
    if (decision.action === "advance") blind += 1;
  }
  assert.equal(blind, 0, "an unpainted terminal must never receive a keystroke");
});

test("a dialog key that does not move the screen is not re-sent until the budget is gone", async () => {
  let clock = 0;
  const sent = [];
  const result = await driveStartupDialogs({
    // A stale trust fragment that never clears — the shape that used to burn the
    // whole startup allowance answering a dialog nobody was showing.
    policy: resolveStartupHandshakePolicy({ [STARTUP_DIALOG_BUDGET_ENV]: "60000" }),
    screen: () => "[t] trust this directory   [r] run reduced",
    isComposerReady: () => false,
    isTrustUp: () => true,
    isOnboardUp: () => false,
    send: (data) => sent.push(data),
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
  });
  assert.equal(result.reason, "dialog-unresponsive");
  // The bound is on DIALOG ANSWERS, not raw writes: one answer is now the
  // gesture the overlay documents (navigate, then confirm) rather than a single
  // letter it ignores. Same ceiling, expressed in the unit that means something.
  assert.ok(result.steps <= 5, `expected the repeats to be bounded, took ${result.steps} steps`);
  assert.ok(
    sent.length <= 5 * TRUST_GESTURE_WRITES,
    `expected bounded writes, sent ${sent.length}`,
  );
  assert.ok(clock < 20_000, `expected an early stop, ran ${clock}ms`);
  // The measured campaign defect: a bare letter at this prompt is TYPING, and
  // typing arms a barrier that stops Enter deciding. It must never be sent.
  assert.ok(
    sent.every((data) => !/^[a-z]$/i.test(data)),
    `a bare letter was sent to a consent prompt: ${JSON.stringify(sent)}`,
  );
});

test("the first-paint wait resolves on the first byte the CHILD produces", async () => {
  let bytes = 0;
  let clock = 0;
  const result = await waitForFirstPaint({
    producedBytes: () => bytes,
    policy: resolveStartupHandshakePolicy({ [STARTUP_FIRST_PAINT_WAIT_ENV]: "10000" }),
    sleep: async (ms) => {
      clock += ms;
      if (clock >= 2_000) bytes = 4_096;
    },
    now: () => clock,
  });
  assert.equal(result.painted, true);
  assert.ok(result.waitedMs >= 2_000 && result.waitedMs < 10_000, `waited ${result.waitedMs}`);
});

test("the first-paint wait gives up on its own deadline instead of hanging", async () => {
  let clock = 0;
  const result = await waitForFirstPaint({
    producedBytes: () => 0,
    policy: resolveStartupHandshakePolicy({ [STARTUP_FIRST_PAINT_WAIT_ENV]: "3000" }),
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
  });
  assert.equal(result.painted, false);
  assert.ok(result.waitedMs >= 3_000, `waited ${result.waitedMs}`);
});

test("the dialog phase is bounded by a deadline, not an iteration count", async () => {
  let clock = 0;
  const sent = [];
  const result = await driveStartupDialogs({
    policy: resolveStartupHandshakePolicy({
      [STARTUP_DIALOG_BUDGET_ENV]: "5000",
      [STARTUP_BLIND_ADVANCE_LIMIT_ENV]: "99",
    }),
    // A screen that is never ready and never a known dialog, and that keeps
    // changing so the unchanged-screen rule cannot end it early.
    screen: () => `frame-${clock}`,
    isComposerReady: () => false,
    isTrustUp: () => false,
    isOnboardUp: () => false,
    send: (data, meta) => sent.push([data, meta.phase]),
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
  });
  assert.equal(result.reason, "dialog-budget");
  assert.ok(clock >= 5_000 && clock < 12_000, `dialog phase ran ${clock}ms`);
  assert.ok(sent.length > 0);
});

test("a trust dialog that clears leads to a ready composer with one gesture", async () => {
  let clock = 0;
  let cleared = false;
  const sent = [];
  const result = await driveStartupDialogs({
    policy,
    screen: () => (cleared ? "› type a task, or /help" : "trust this directory   run reduced"),
    isComposerReady: (s) => /type a task/.test(s),
    isTrustUp: (s) => /trust this directory|run reduced/.test(s),
    isOnboardUp: () => false,
    // Only the CONFIRM decides — modelling the real overlay, where navigation
    // moves the highlight and Enter commits it.
    send: (data) => { sent.push(data); if (data === TRUST_CONFIRM_KEY) cleared = true; },
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
  });
  assert.equal(result.reason, "ready");
  assert.deepEqual(sent, trustGestureKeys(DEFAULT_TRUST_DECISION).map((key) => key.data));
  assert.equal(result.steps, 1, "one dialog answer, however many keystrokes it costs");
  assert.equal(result.blindAdvancesUsed, 0);
});

test("the trust answer is a navigation gesture then a confirm, never a bare letter", () => {
  const keys = trustGestureKeys("trusted");
  assert.ok(keys.length >= 2, "trust must cost a deliberate gesture, not one key");
  // Navigation FIRST is load-bearing twice over: it selects the non-default
  // option, and it is the ONLY gesture that clears the Enter barrier that any
  // earlier stray keystroke would have armed.
  assert.equal(keys[0].data, TRUST_SELECT_KEY);
  assert.equal(keys.at(-1).data, TRUST_CONFIRM_KEY);
  assert.ok(
    keys.every((key) => !/^[a-z]$/i.test(key.data)),
    `a bare letter cannot answer a consent prompt: ${JSON.stringify(keys)}`,
  );
  // Repeating the move is idempotent because the overlay CLAMPS at the last
  // option, so the gesture does not depend on how many options it renders.
  assert.ok(keys.filter((key) => key.data === TRUST_SELECT_KEY).length >= 2);
});

test("the safe trust decision is answered with Esc, the outcome the prompt itself maps it to", () => {
  const keys = trustGestureKeys("reduced");
  assert.deepEqual(keys.map((key) => key.data), [TRUST_CANCEL_KEY]);
});

test("the trust decision is policy, and defaults to the one the runners assert on argv", () => {
  assert.equal(resolveStartupHandshakePolicy({}).trustDecision, DEFAULT_TRUST_DECISION);
  assert.equal(
    resolveStartupHandshakePolicy({ [STARTUP_TRUST_DECISION_ENV]: "reduced" }).trustDecision,
    "reduced",
  );
  // An unrecognised value must not be read as a decision.
  assert.equal(
    resolveStartupHandshakePolicy({ [STARTUP_TRUST_DECISION_ENV]: "yes-please" }).trustDecision,
    DEFAULT_TRUST_DECISION,
  );
});

test("regression: goal10k — five `r` keystrokes at the trust prompt never answered it", async () => {
  // The live capture (2026-07-28, 8/8 attempts): the overlay is up, the harness
  // writes `r`, the letter is handed to the composer as TYPING, the overlay's
  // footer switches to "(also re-enables enter)" — Enter now refuses — and the
  // screen never changes again. Model exactly that: letters are inert, and only
  // a navigation gesture followed by Enter decides.
  let clock = 0;
  let selection = 0;
  let typed = false;
  let decided = false;
  const sent = [];
  const result = await driveStartupDialogs({
    policy,
    screen: () => (decided ? "› type a task, or /help" : `trust check sel=${selection} typed=${typed}`),
    isComposerReady: (s) => /type a task/.test(s),
    isTrustUp: (s) => /trust check/.test(s),
    isOnboardUp: () => false,
    send: (data) => {
      sent.push(data);
      if (data === TRUST_SELECT_KEY) { selection = Math.min(1, selection + 1); typed = false; return; }
      if (data === TRUST_CANCEL_KEY) { decided = true; return; }
      if (data === TRUST_CONFIRM_KEY) { if (!typed) decided = true; return; }
      if (/^[a-z]$/i.test(data)) typed = true;
    },
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
  });
  assert.equal(result.reason, "ready", "the documented gesture must clear the ceremony");
  assert.equal(selection, 1, "the gesture must move off the safe default before confirming");
  assert.equal(typed, false, "the harness must never leave the prompt's typing barrier armed");
});

test("rule 8: the pending second Enter outranks every other startup action", () => {
  // The trust dialog is STILL painted while its confirmation is pending, so `trustUp` is true too.
  // If `trust` won, the driver would re-send its navigation gesture — and any key that is not the
  // confirming Enter backs the confirmation out, so the ceremony could never be left.
  const decision = startupHandshakeAction({
    painted: true,
    trustUp: true,
    trustConfirmPending: true,
    policy,
  });
  assert.equal(decision.action, "trust-confirm");
});

test("rule 8: an overlay that asks for a second Enter is answered, with exactly one", async () => {
  // Models the product as of commit e1325454 (`consent-gesture.ts` rules 6-8), using the overlay's
  // OWN notice sentence so the harness is bound to the product's words, not to a guess:
  //   - directory trust persists, so the first Enter only ASKS;
  //   - ANY key that is not the confirming Enter backs the pending confirmation out;
  //   - navigation clamps and never wraps.
  let clock = 0;
  let selection = 0;
  let awaiting = false;
  let decided = false;
  const sent = [];
  const result = await driveStartupDialogs({
    policy,
    screen: () => {
      if (decided) return "› type a task, or /help";
      if (awaiting) return "trust check — “trusted” is saved and outlives this run — press enter again to confirm";
      return `trust check sel=${selection}`;
    },
    isComposerReady: (s) => /type a task/.test(s),
    isTrustUp: (s) => /trust check/.test(s),
    isOnboardUp: () => false,
    isConsentConfirmPending: (s) => consentConfirmPendingText(s),
    send: (data) => {
      sent.push(data);
      if (data === TRUST_CONFIRM_KEY) {
        if (awaiting) decided = true;
        else awaiting = true;
        return;
      }
      // Rule 8: anything else backs the pending confirmation out.
      awaiting = false;
      if (data === TRUST_SELECT_KEY) selection = Math.min(1, selection + 1);
    },
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
  });
  assert.equal(result.reason, "ready", "the persisted grant must be confirmed, not looped on");
  assert.equal(selection, 1, "the gesture must still choose the option it means");
  assert.equal(
    sent.filter((key) => key === TRUST_CONFIRM_KEY).length,
    2,
    "exactly two Enters: one to ask, one to confirm",
  );
  assert.equal(sent.at(-1), TRUST_CONFIRM_KEY, "the confirming Enter must be the LAST key sent");
});

test("rule 8: an overlay that commits on the first Enter is never sent a second one", async () => {
  // The build the campaign is running commits on the first Enter and never paints the notice. An
  // unconditional second Enter would land in the composer it just opened.
  let clock = 0;
  let selection = 0;
  let decided = false;
  const sent = [];
  const result = await driveStartupDialogs({
    policy,
    screen: () => (decided ? "› type a task, or /help" : `trust check sel=${selection}`),
    isComposerReady: (s) => /type a task/.test(s),
    isTrustUp: (s) => /trust check/.test(s),
    isOnboardUp: () => false,
    isConsentConfirmPending: (s) => consentConfirmPendingText(s),
    send: (data) => {
      sent.push(data);
      if (data === TRUST_SELECT_KEY) { selection = Math.min(1, selection + 1); return; }
      if (data === TRUST_CONFIRM_KEY) decided = true;
    },
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
  });
  assert.equal(result.reason, "ready");
  assert.equal(sent.filter((key) => key === TRUST_CONFIRM_KEY).length, 1);
});

test("a never-painting child is reported as never-painted, not as an isolation failure", async () => {
  let clock = 0;
  const sent = [];
  const events = [];
  const result = await performStartupHandshake({
    policy: resolveStartupHandshakePolicy({ [STARTUP_FIRST_PAINT_WAIT_ENV]: "4000" }),
    producedBytes: () => 0,
    screen: () => "",
    isComposerReady: () => false,
    isTrustUp: () => false,
    isOnboardUp: () => false,
    send: (data) => sent.push(data),
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    spawnedAt: 0,
    record: (event) => events.push(event),
  });
  assert.equal(result.painted, false);
  assert.equal(result.reason, "never-painted");
  assert.deepEqual(sent, [], "a silent child must receive nothing at all");
  assert.equal(events.find((e) => e.type === "startup_first_paint")?.painted, false);
});

test("the startup overhead a driver may incur is derived, not guessed", () => {
  const overhead = startupOverheadBudgetMs(policy, 45_000);
  assert.equal(overhead, DEFAULT_FIRST_PAINT_WAIT_MS + policy.dialogBudgetMs + 45_000 + SHUTDOWN_ALLOWANCE_MS);
  // It must cover the waits the drivers actually perform, or the outer kill
  // timer shoots a runner that is behaving exactly as designed.
  assert.ok(overhead >= policy.firstPaintWaitMs + 45_000);
});

test("the healthy path is unchanged: a composer already up costs zero keystrokes", async () => {
  let clock = 0;
  const sent = [];
  const result = await performStartupHandshake({
    policy: resolveStartupHandshakePolicy({}),
    producedBytes: () => 8_192,
    screen: () => "› type a task, or /help    status=ready",
    isComposerReady: (s) => /type a task/.test(s),
    isTrustUp: () => false,
    isOnboardUp: () => false,
    send: (data) => sent.push(data),
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    spawnedAt: 0,
  });
  assert.equal(result.painted, true);
  assert.equal(result.reason, "ready");
  assert.deepEqual(sent, []);
  // The historical settle floor from spawn is preserved.
  assert.ok(clock >= resolveStartupHandshakePolicy({}).startupWaitMs);
});
