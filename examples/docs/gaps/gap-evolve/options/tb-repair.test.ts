// Options of the repair loop: the scripted stand-in model writes the fix in the edit phase; the
// guarded sandbox, the loop, the checkpoints and the task's tests are real.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as output } from "./tb-repair-output.ts";
import { ScriptedTerminalAgent } from "./scripted-terminal-agent.ts";
import { main } from "./tb-repair.ts";

export const EXPECTED = [
  "defaults                    5 steps (0 inherited), validations pass, checkpoints 12, last finalized",
  "stopOnValidationPass false  10 steps (0 inherited), validations pass pass, checkpoints 22, last finalized",
  "resume after 3 steps        10 steps (3 inherited), validations fail pass, checkpoints 16, last finalized",
  "sandboxRoot elsewhere: Terminal-Bench safe repair runtime currently requires sandboxRoot to equal task.taskDir"
];

test("the loop stops at the first pass unless told not to, and a resume skips the steps it inherits", async (t) => {
  t.mock.method(console, "log", () => {});
  const agent = new ScriptedTerminalAgent();
  assert.deepEqual(await main(agent), EXPECTED);
  // One model call per phase run, plus one for the tool result in each edit phase that runs:
  // 5 + 1, then 10 + 2, then the resume's 7 phases (3 inherited) + 1.
  assert.equal(agent.calls, 6 + 12 + 8);
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
