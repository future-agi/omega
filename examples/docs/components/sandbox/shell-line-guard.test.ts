// The shell-line guard, through inspectCommand: every program in the line and every path it names,
// after expansion, is checked; what cannot be decided before bash runs is returned for a gate.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./shell-line-guard.ts";

const DENIED_RM = "refused: Sandbox command is denied by policy: rm";
const PROTECTED = "refused: Sandbox anti-leak policy forbids command referencing protected path: .env";

test("the guard refuses denied programs and protected paths anywhere in the line", async (t) => {
  t.mock.method(console, "log", () => {});
  const verdicts = (await main()).map((line) => line.replace(/^.{30} /, ""));
  assert.deepEqual(verdicts, [
    DENIED_RM,
    DENIED_RM,
    `${DENIED_RM} (find -delete)`,
    "refused: Sandbox command is denied by policy: sudo",
    PROTECTED,
    PROTECTED,
    PROTECTED,
    PROTECTED,
    "runs, a gate must ask: unresolvable_shell_construct, unresolvable_path_shape",
    "runs",
    "runs"
  ]);
});
