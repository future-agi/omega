// Stop a stuck loop, live: the page's "A real model" command, on OpenAI. It needs OPENAI_API_KEY and
// bills your account. A real model may read the log before it repeats a call three times, so the
// test checks the run called the tools and ended with an answer, not that a guard fires. A failed
// model call throws, so a bad key fails the test.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... node --import tsx --test examples/docs/how-to/agents/ha/stop-a-stuck-loop.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { keySkip, runCommand } from "../../../_shared/live-command.ts";

test("the stuck-loop example runs on a real OpenAI model and ends", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["--import", "tsx", "--experimental-loader", "./examples/docs/_shared/workspace-resolve.mjs", "examples/docs/gaps/gap-verify/stuck-loop.ts"], {
    env: { OMEGA_LIVE_MODEL: "openai:gpt-4o-mini" }
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^run_tests {7}\d+ failing/m, "the model ran the tests");
  assert.match(run.stdout, /^answer {10}\S/m, "the run ended with an answer");
});
