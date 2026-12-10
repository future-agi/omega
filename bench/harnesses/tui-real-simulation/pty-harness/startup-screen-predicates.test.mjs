/**
 * Pins the startup-screen predicates, and specifically the drift that cost a real run.
 *
 * `run-convo.mjs` carried a copy of `trustUpText` that lacked the `how much of this machine`
 * alternative `run-task.mjs` had learned. Against a trust modal worded that way the runner did not
 * recognise a modal was up, sent the trust answer key regardless, and the TUI submitted a bare `r` to
 * the model AS THE TASK — burning the session on a one-character prompt and leaving the real prompt
 * untyped, because the composer never went idle again inside the stability budget.
 */

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  approvalUpText,
  blockingDialogText,
  composerAvailableText,
  composerReadyText,
  onboardUpText,
  startupBusyText,
  trustUpText,
} from "./startup-screen-predicates.mjs";

const here = dirname(fileURLToPath(import.meta.url));

test("the trust modal is recognised by its question, not only by the words 'trust check'", () => {
  assert.equal(trustUpText("how much of this machine should omega use?"), true);
  assert.equal(trustUpText("trust check"), true);
  assert.equal(trustUpText("[r] run reduced  [t] trust"), true);
  assert.equal(trustUpText("› type a task, or /help"), false);
});

test("a busy composer is never treated as available", () => {
  const busy = "› working… Esc or Ctrl-C to interrupt\nagent working · ⌃C stop";
  assert.equal(startupBusyText(busy), true);
  assert.equal(composerAvailableText(busy), false);

  const idle = "› type a task, or /help\n⏎ send · / commands · @ files";
  assert.equal(composerAvailableText(idle), true);
  assert.equal(composerReadyText(idle), true);
});

test("onboarding and approval screens are recognised", () => {
  assert.equal(onboardUpText("complete setup"), true);
  assert.equal(onboardUpText("how do you want to start"), true);
  assert.equal(approvalUpText("[o] run once"), true);
  assert.equal(approvalUpText("[d] deny"), true);
  assert.equal(approvalUpText("› type a task, or /help"), false);
});

// The overlay the product actually paints today. Its bracketed letter hints are gone — bare letters
// stopped being decisions — and its footer has TWO forms, only one of which says "enter confirm".
// A driver blind to it does not fail: it waits, and the task burns its whole wall-clock budget with
// the prompt on screen. Every line below is copied from a real capture.
test("the CURRENT approval overlay is recognised in both of its footer states", () => {
  assert.equal(approvalUpText("⚠ Omega wants to run this command · this tool can change or destroy state"), true);
  assert.equal(approvalUpText("Approval required"), true);
  assert.equal(approvalUpText("deny: don't run it (Esc)"), true);
  assert.equal(
    approvalUpText("↑/↓ or tab select (also re-enables enter) · esc deny · your typing is kept for your next message"),
    true,
  );
  // The trust ceremony's own footer must not be read as an approval — they are answered differently.
  assert.equal(approvalUpText("↑/↓ or tab select · esc runs reduced · recorded per-directory"), false);
});

test("an overlay that owns the keyboard is named, so a blocked composer is not blamed on the agent", () => {
  // Verbatim from the goal10k captures where 8/8 attempts were filed as
  // `prompt-never-echoed` while this was still the painted screen.
  const trustScreen = "⚠ New directory — trust check\n run reduced  trust this directory\n"
    + "↑/↓ or tab select · enter confirm · esc runs reduced  ·  recorded per-directory";
  assert.equal(blockingDialogText(trustScreen), "trust");
  assert.equal(blockingDialogText("how do you want to start?"), "onboarding");
  assert.equal(blockingDialogText("Omega wants to run this command"), "approval");
  // A free keyboard must keep the caller's existing reason — the healthy path
  // and every genuine "the agent never took the prompt" stay untouched.
  assert.equal(blockingDialogText("› type a task, or /help"), undefined);
  assert.equal(blockingDialogText(""), undefined);
});

test("neither runner re-declares a screen predicate — one definition, two callers", () => {
  for (const runner of ["run-task.mjs", "run-convo.mjs"]) {
    const source = readFileSync(join(here, runner), "utf8");
    for (const name of [
      "composerReadyText",
      "startupBusyText",
      "trustUpText",
      "onboardUpText",
      "approvalUpText",
      "composerAvailableText",
    ]) {
      assert.equal(
        new RegExp(`const\\s+${name}\\s*=`).test(source),
        false,
        `${runner} re-declares ${name}; it must import it from startup-screen-predicates.mjs so the two runners cannot drift`
      );
    }
    assert.match(source, /from "\.\/startup-screen-predicates\.mjs"/);
  }
});
