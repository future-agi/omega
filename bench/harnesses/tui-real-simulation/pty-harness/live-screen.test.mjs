/**
 * The live screen vs. the byte tail — the distinction that decides whether an attempt runs at all.
 *
 * `composerAvailable` is negation-based (composer painted AND nothing says "working…"). Evaluated over
 * `recent(buf)` — a scrollback window holding several repaints at once — one stale frame pins it false
 * permanently, and `waitStableComposer` then burns its whole budget and aborts a terminal that is
 * sitting idle at a ready prompt as `composer-never-stable`.
 *
 * The frames below are the shape a real Codex/gpt-5.6-terra startup produced: a working frame, then a
 * repaint back to the idle composer. The byte tail still contains both; the emulator's viewport shows
 * only what is actually on screen.
 */

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { test } from "node:test";

import { createLiveScreen } from "./live-screen.mjs";
import { composerAvailableText, turnIdleAgainText } from "./startup-screen-predicates.mjs";

const CLEAR = "\x1b[2J\x1b[H";
const WORKING_FRAME = `${CLEAR}│ › ▍ working… Esc or Ctrl-C to interrupt\r\nagent working · ⌃C stop · ⏎ queue next turn\r\ngpt-5.6-terra · ctx 5%\r\n`;
const IDLE_FRAME = `${CLEAR}│ › ▍ type a task, or /help\r\n⏎ send · / commands · @ files · ⇧⏎ newline · ↑/⌃R history · ⌃C stop\r\ngpt-5.6-terra · ctx 7%\r\n`;

function byteTail(raw) {
  const strip = (s) => s
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\x1b[()][AB0]/g, "")
    .replace(/\x1b[=>]/g, "")
    .replace(/\x1b\][0-9];[^\x07]*\x07/g, "")
    .replace(/\r/g, "");
  return strip(raw.slice(-12000)).slice(-1800);
}

test("a stale working frame in the byte tail hides an idle composer; the viewport does not", async () => {
  const stream = WORKING_FRAME + IDLE_FRAME;

  // The old signal: both frames are inside the window, so the composer looks busy forever.
  const tail = byteTail(stream);
  assert.match(tail, /type a task/i, "the tail does contain the live composer");
  assert.match(tail, /working…/i, "and it also still contains the stale working frame");
  assert.equal(
    composerAvailableText(tail),
    false,
    "regression: over a byte tail the idle composer is invisible — this is the composer-never-stable defect"
  );

  // The fix: ask the emulator what is on screen.
  const screen = createLiveScreen({ columns: 100, rows: 40 });
  screen.write(stream);
  const viewport = await screen.drain();
  assert.match(viewport, /type a task/i);
  assert.doesNotMatch(viewport, /working…/i, "the working frame was repainted away and must not survive");
  assert.equal(composerAvailableText(viewport), true);
});

test("the viewport reports a genuinely busy terminal as busy", async () => {
  const screen = createLiveScreen({ columns: 100, rows: 40 });
  screen.write(IDLE_FRAME + WORKING_FRAME);
  const viewport = await screen.drain();
  assert.equal(composerAvailableText(viewport), false);
});

test("text() is synchronous and settles to the drained viewport", async () => {
  const screen = createLiveScreen({ columns: 100, rows: 40 });
  screen.write(IDLE_FRAME);
  const drained = await screen.drain();
  assert.equal(screen.text(), drained);
  assert.match(screen.text(), /type a task/i);
});

/**
 * The same defect, one predicate over: `run-convo.mjs` moved its screen reads to the viewport and
 * left a comment saying "See live-screen.mjs". `run-task.mjs` — the driver the corpus campaign
 * actually runs — kept deciding SETTLE from `recent(buf)` until 2026-08-20, so a turn that had
 * already answered and returned to an idle prompt was never observed to finish. It burned the whole
 * budget and was recorded `no-meaningful-progress` at `--timeout 0`, or `timeout` with one set.
 *
 * The answer frame between the two repaints is what makes this concrete: the model DID answer.
 */
const ANSWER_FRAME = `${CLEAR}▌ omega\r\nOMEGA_PREFLIGHT_OK\r\n│ › ▍ working… Esc or Ctrl-C to interrupt\r\n`;

test("a settled turn is invisible in the byte tail and obvious in the viewport", async () => {
  // working… -> answer -> back to idle. Exactly the order a real capture records.
  const stream = WORKING_FRAME + ANSWER_FRAME + IDLE_FRAME;

  const tail = byteTail(stream);
  assert.match(tail, /type a task, or/i, "the tail holds the idle composer");
  assert.match(tail, /working…/i, "AND a stale working frame from two repaints ago");
  assert.equal(
    turnIdleAgainText(tail),
    false,
    "regression: over a byte tail the turn never settles — the attempt burns its full wall clock"
  );

  const screen = createLiveScreen({ columns: 100, rows: 40 });
  screen.write(stream);
  const viewport = await screen.drain();
  assert.equal(turnIdleAgainText(viewport), true, "the viewport shows an idle prompt, so the turn settled");
});

test("a turn still working does not settle, in the viewport", async () => {
  const screen = createLiveScreen({ columns: 100, rows: 40 });
  screen.write(IDLE_FRAME + ANSWER_FRAME);
  const viewport = await screen.drain();
  assert.match(viewport, /working…/i);
  assert.equal(turnIdleAgainText(viewport), false, "an answer on screen is not a settled turn while it still says working…");
});

/**
 * The two tests above pin the PREDICATE. The defect was the WIRING: the predicate was fine, it was
 * simply handed `recent(buf)`. So pin the call site too — a structural check is the only thing that
 * catches "someone passed the tail again", and this exact regression has now happened once per
 * driver.
 */
test("run-task decides settle from the emulator viewport, never the byte tail", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(resolve(here, "run-task.mjs"), "utf8");

  assert.match(src, /liveScreen\.write\(chunk\)/, "the emulator must be fed every PTY chunk");
  assert.match(src, /const screen = liveScreen\.text\(\);/, "the settle read must come from the viewport");
  assert.match(src, /const readyAgain = turnIdleAgainText\(screen\);/, "and be evaluated over that viewport");
  assert.doesNotMatch(src, /turnIdleAgainText\(tail\)/, "regression: settle decided from scrollback");
  assert.doesNotMatch(
    src,
    /readyAgain && !\/working…\/\.test\(tail\)/,
    "regression: the stale-frame form that could never settle"
  );
});

/**
 * The settle fix was one of SEVEN scrollback readers in this driver. run-convo.mjs converted all of
 * its equivalents; run-task.mjs had converted none. `approvalUp` is the one with teeth: a stale
 * approval frame still inside the 1800-char window makes the driver send Down+Enter into a LIVE
 * COMPOSER, submitting whatever the operator typed as a consent gesture.
 *
 * `recent()` was deleted outright rather than left unused, so the strongest available assertion is
 * that no call to it exists at all.
 */
test("every screen predicate in run-task reads the viewport, and the byte-tail helper is gone", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(resolve(here, "run-task.mjs"), "utf8");
  const code = src
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join("\n");

  for (const predicate of ["composerReady", "composerAvailable", "trustUp", "onboardUp", "approvalUp"]) {
    assert.match(
      code,
      new RegExp(`const ${predicate} = \\(\\) => ${predicate}Text\\(liveScreen\\.text\\(\\)\\)`),
      `${predicate} must read the emulator viewport, not the byte tail`
    );
  }
  assert.match(code, /blockingDialogText\(liveScreen\.text\(\)\)/, "the blocking-dialog probe must read the viewport");
  assert.match(code, /screen: \(\) => liveScreen\.text\(\)/, "the reported screen must be the viewport");
  assert.doesNotMatch(code, /\brecent\(/, "regression: the byte-tail helper is back");
});
