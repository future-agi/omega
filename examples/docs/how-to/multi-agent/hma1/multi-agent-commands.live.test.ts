// The multi-agent guides' "run it on OpenAI" commands, each exactly as its page shows. They need
// OPENAI_API_KEY and bill your account, so each is skipped until the key is set. The keyless runs
// of the same pages on a real model are in the other *.live.test.ts files in this folder. Each
// expected line is one a run prints only when its model calls succeeded: with a bad key, fan-out and
// plan-solve-verify print "status: failed", the society "status: failed", and the others throw.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... node --import tsx --test examples/docs/how-to/multi-agent/hma1/multi-agent-commands.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { keySkip, runCommand } from "../../../_shared/live-command.ts";

const skip = keySkip("OPENAI_API_KEY");
const COMMANDS: [string, string[], RegExp][] = [
  ["fan-out-research", ["Should our job queue move from Redis to SQLite?"], /^status: succeeded$/m],
  ["hand-off-between-agents", ["I was charged twice for May."], /^billing: \S/m],
  ["let-a-model-delegate", [], /^delegated: true\nexecutionSucceeded: true$/m],
  ["plan-solve-verify", [], /^status: succeeded$/m],
  ["review-research-with-a-society", [], /^status: completed$/m]
];

for (const [name, args, expected] of COMMANDS) {
  test(`${name}: the page's OpenAI command`, { skip }, () => {
    const run = runCommand("node", ["--import", "tsx", `examples/docs/how-to/multi-agent/hma1/${name}.ts`, ...args]);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, expected);
  });
}
