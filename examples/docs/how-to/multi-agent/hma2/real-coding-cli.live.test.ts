// Supervise CLI coding agents, live: the page's "a real coding CLI" command. It runs Codex, which
// must be installed and signed in, on a checkout you name, and bills your OpenAI account, so it is
// skipped until OPENAI_API_KEY and OMEGA_DOCS_LIVE_CHECKOUT (an absolute path to a scratch git
// checkout) are set.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... OMEGA_DOCS_LIVE_CHECKOUT=/abs/scratch-checkout \
//     node --import tsx --test examples/docs/how-to/multi-agent/hma2/real-coding-cli.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { keySkip, runCommand } from "../../../_shared/live-command.ts";

test("the page's Codex command runs a supervised session", { skip: keySkip("OPENAI_API_KEY", "OMEGA_DOCS_LIVE_CHECKOUT") }, () => {
  const run = runCommand("node", ["--import", "tsx", "--experimental-loader", "./examples/docs/_shared/workspace-resolve.mjs", "examples/docs/how-to/multi-agent/hma2/real-coding-cli.ts", process.env.OMEGA_DOCS_LIVE_CHECKOUT!, "Add a test for formatPrice."]);
  assert.equal(run.code, 0, run.stderr);
  // A failed, cancelled or timed-out session also exits 0; only a finished one passes.
  assert.match(run.stdout, /^succeeded: /m);
});
