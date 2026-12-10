import assert from "node:assert/strict";
import test from "node:test";
import {
  createPromptSubmissionEvidence,
  pastedInputReceiptMatches,
  promptInputAttemptModes,
  promptInputEchoMatches,
} from "./pty-input-evidence.mjs";

test("accepts the TUI long-paste receipt only when its character count matches", () => {
  const input = "x".repeat(931);
  const screen = [
    "\u256d\u2500\u2500\u256e",
    "\u2502 \u203a [pasted 931 chars \u2014 sent in full]\u258d \u2502",
    "\u2570\u2500\u2500\u256f",
  ].join("\n");

  assert.equal(pastedInputReceiptMatches(screen, input), true);
  assert.equal(pastedInputReceiptMatches(screen, `${input}x`), false);
});

test("rejects prose that merely mentions a paste receipt", () => {
  const input = "Please print [pasted 42 chars - sent in full].";
  assert.equal(pastedInputReceiptMatches(input, input), false);
});

test("supports comma-separated counts and the non-cursor frame", () => {
  const input = "x".repeat(12_345);
  assert.equal(
    pastedInputReceiptMatches("\u2502 \u203a [pasted 12,345 chars - sent in full] \u2502", input),
    true,
  );
});

test("matches line-count paste receipts only when the full input count agrees", () => {
  const input = ["one", "two", "three"].join("\n");
  const screen = "\u2502 \u203a [pasted 3 lines #2 \u2014 sent in full]\u258d \u2502";

  assert.equal(pastedInputReceiptMatches(screen, input), true);
  assert.equal(pastedInputReceiptMatches(screen, `${input}\nfour`), false);
});

test("does not count a terminal newline as an extra pasted line", () => {
  const input = "one\ntwo\nthree\n";
  const screen = "\u2502 \u203a [pasted 3 lines \u2014 sent in full]\u258d \u2502";

  assert.equal(pastedInputReceiptMatches(screen, input), true);
  assert.equal(pastedInputReceiptMatches(screen, `${input}four\n`), false);
});

test("accepts the exact submitted-user collapsed-paste receipt", () => {
  const input = "one\ntwo\nthree";
  const screen = "\u258c you\n  [pasted 3 lines \u2014 sent in full]\n\n\u258c omega";

  assert.equal(pastedInputReceiptMatches(screen, input), true);
  assert.equal(pastedInputReceiptMatches(screen, `${input}\nfour`), false);
});

test("does not accept a partially rendered multiline clipboard paste", () => {
  const input = [
    "It now says:",
    "- Current APN name: internet",
    "- MMSC URL: http://mms.carrier.com/mms/wapenc",
    "The picture message still did not work.",
  ].join("\n");

  assert.equal(promptInputEchoMatches("It now says:\n- Current APN name: internet", input), false);
  assert.equal(promptInputEchoMatches(input, input), true);
});

test("matches a long prompt whose wrap boundary injects composer frame glyphs into the tail", () => {
  // WebVoyager's fixed final sentence always wraps in the ~98-col composer box,
  // so a │ frame glyph lands between "numbers, or" and "values" in the tail
  // window. The matcher must strip frame columns and still find the tail.
  const input = [
    "Browse the live public website https://dictionary.cambridge.org/ to complete this WebVoyager benchmark task.",
    "How many meanings of \"unblemished\" are given in Cambridge Dictionary?",
    "Report the final answer including the specific names, numbers, or values the task asks for.",
  ].join("\n");
  const wrappedComposer = [
    "│ › Browse the live public website https://dictionary.cambridge.org/ to complete this   │",
    "│   WebVoyager benchmark task. How many meanings of \"unblemished\" are given in Cambridge   │",
    "│   Dictionary? Report the final answer including the specific names, numbers, or           │",
    "│   values the task asks for.▍                                                              │",
  ].join("\n");
  assert.equal(promptInputEchoMatches(wrappedComposer, input), true);
  // Anti-tamper: a screen missing the real tail text still rejects.
  assert.equal(promptInputEchoMatches("│ › some unrelated prompt text │", input), false);
});

test("waits through a partial submitted-user repaint for the complete multiline frame", () => {
  const input = [
    "It now says:",
    "- Current APN name: internet",
    "- MMSC URL: http://mms.carrier.com/mms/wapenc",
    "The picture message still did not work.",
  ].join("\n");
  const evidence = createPromptSubmissionEvidence(input);

  assert.deepEqual(evidence.observe(`\u258c you\n${input.split("\n").slice(0, 2).join("\n")}`), {
    submitEchoed: false,
    sawSubmittedUser: true,
    sawCompleteInput: false,
  });
  assert.deepEqual(evidence.observe(`\u258c you\n${input}`), {
    submitEchoed: true,
    sawSubmittedUser: true,
    sawCompleteInput: true,
  });
  assert.equal(evidence.failureReason(), null);
});

test("keeps partial head-or-tail matching for ordinary single-line typing", () => {
  const input = "Please check the network settings and report the current status.";

  assert.equal(promptInputEchoMatches("Please check the network settings", input), true);
});

test("falls back from clipboard to bracketed paste for multiline input", () => {
  assert.deepEqual(promptInputAttemptModes("first\nsecond"), ["clipboard", "bracketed"]);
  assert.deepEqual(promptInputAttemptModes("first\nsecond", "bracketed"), ["bracketed"]);
  assert.deepEqual(promptInputAttemptModes("ordinary input"), [undefined, undefined, undefined]);
});
