/**
 * How an INTERACTIVE chat turn spends model rounds — one concern: the short working-style block the
 * chat prompt carries on a non-benchmark assembly whose chat skeptic is armed (a TTY, non-`--json` run).
 *
 * Measured 2026-09-24 on the 12-task gpt-6-luna harness bench (omega-rel-preshell): 5-8 main-model
 * calls per task at 2-4 s each, where Codex CLI needs about 4. The model already batched file READS
 * (a three-file read came back as three calls in one response), but made every EDIT its own round —
 * refactor-extract edited signup.js, then invite.js, then wrote email.js: three rounds for three
 * independent writes — and after `node test.js` passed it wrote one more hand-made `node -e`
 * assertion battery, one more round. The runtime already runs a response's calls in order, state-
 * changing ones one at a time (core `runtime.ts`: every non-read-only call is a serial barrier), so
 * several edits in one response are safe.
 *
 * The line about a commit message, December 2026: with nothing committed, gpt-6.3-astra wrote it from the chat in 22 answers of 22,
 * once about `let` and `var`, which had only been talked about. With the line it reads the changes first. Weaker words did not hold in a chat
 * that had been about something else.
 *
 * Benchmark assemblies (`chatBenchmarkAssembly`) never carry this block: their prompt is exact.
 */
import { appendCompletionInstructions } from "@omega/core";

export const CHAT_INTERACTIVE_WORK_STYLE_INSTRUCTIONS = [
  "# Interactive turns",
  "Every response costs the person waiting seconds, so save round trips:",
  "- A question gets an answer, not work. When the person asks what something is, what it does, where it is or how it works, read what " +
    "you need and answer. Run no tests, builds or programs for it, unless the question is about their result. The guidance above on " +
    "verifying and on executed checks is for changes you make, not for what you have read.",
  "- When the person asks for a commit message, a release note or a changelog, the first thing you do is look at git, also when this " +
    "chat was about something else: `git status` and `git diff`, and for a release note `git log` since the last tag too. Write it from " +
    "what they show.",
  "- Put independent calls in one response. Read the files the request names directly (no listing or searching for them first), " +
    "all at once, together with any command a change needs you to observe first, such as the failing test.",
  "- Make every edit you already know in ONE response: several changes to one file go in a single edit_file call (its `edits` array), " +
    "and edits to different files plus any new file go side by side in the same response; a rename across three files is one response " +
    "with three edit_file calls. Do not re-read a file you just edited; the edit result shows the change.",
  "- Verify once: run the tests that cover the change, or the check the request asks for, and when it passes, answer. Do not add more " +
    "ad-hoc checks, diffs or re-runs unless the request asks for them. That run satisfies the verification guidance above.",
].join("\n");

/** Append the block once; a prompt that already carries it is returned unchanged. */
export function appendInteractiveWorkStyle(instructions: string): string {
  return appendCompletionInstructions(instructions, CHAT_INTERACTIVE_WORK_STYLE_INSTRUCTIONS);
}
