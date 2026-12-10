// Verify before you answer, live: the page's "A real model" command, on Anthropic. It needs
// ANTHROPIC_API_KEY and bills your account. A real model may open both sites at once and never be
// refused, so the test checks the run fetched a page and ended with a checked, graded answer, not
// that the check refused. A failed model call throws, so a bad key fails the test.
//
//   OMEGA_DOCS_LIVE=1 ANTHROPIC_API_KEY=... node --import tsx --test examples/docs/how-to/agents/ha/verify-before-you-answer.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { keySkip, runCommand } from "../../../_shared/live-command.ts";

test("the research example runs on a real Anthropic model and is graded", { skip: keySkip("ANTHROPIC_API_KEY") }, () => {
  const run = runCommand("node", ["--import", "tsx", "--experimental-loader", "./examples/docs/_shared/workspace-resolve.mjs", "examples/docs/gaps/gap-verify/research-answer.ts"], {
    env: { OMEGA_LIVE_MODEL: "anthropic:claude-sonnet-4-6" }
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^tool: {5}web_fetch /m, "the model opened a page");
  assert.match(run.stdout, /^answer: {3}\S.* \(completion check: \w+\)$/m, "the answer went through the completion check");
  assert.match(run.stdout, /^held-out: proven (true|false), /m, "the answer was graded");
});
